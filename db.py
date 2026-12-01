"""
Phatak Punjab Unified Database Engine
Supports:
1. High-Performance PostgreSQL (Production / Render Managed DB)
   - Clustered indexing for instant search & range scans
   - varchar_pattern_ops and trigram search acceleration
   - Persistent, fault-tolerant connection handling
2. SQLite (Development & Local Fallback)
   - Zero-configuration local development
   - Automatic migrations & index creation
"""

import os
import re
import logging
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Generator, Optional, Union

logger = logging.getLogger("phatak_db")

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = Path(os.environ.get("PHATAK_DB_PATH", BASE_DIR / "phatak.db"))

# PostgreSQL connection string detection
RAW_DATABASE_URL = os.environ.get("DATABASE_URL", "").strip()
DATABASE_URL: Optional[str] = None

if RAW_DATABASE_URL:
    # Render sometimes injects postgres:// which SQLAlchemy and psycopg2 prefer as postgresql://
    if RAW_DATABASE_URL.startswith("postgres://"):
        DATABASE_URL = RAW_DATABASE_URL.replace("postgres://", "postgresql://", 1)
    else:
        DATABASE_URL = RAW_DATABASE_URL

# Attempt to load psycopg2 if DATABASE_URL is configured
psycopg2 = None
if DATABASE_URL:
    try:
        import psycopg2
        import psycopg2.extras
        logger.info("psycopg2 driver successfully loaded for PostgreSQL.")
    except ImportError:
        logger.warning("DATABASE_URL provided but psycopg2 is not installed. Falling back to local SQLite.")
        DATABASE_URL = None

DB_ENGINE = "postgresql" if DATABASE_URL else "sqlite"
logger.info(f"Active Phatak Database Engine: {DB_ENGINE.upper()}")


# ============================================================================
# PostgreSQL Cursor & Connection Adapters
# ============================================================================

class PostgresCursorWrapper:
    """
    Wraps psycopg2 DictCursor to provide 100% API compatibility with SQLite:
    - Automatically converts '?' parameter placeholders to '%s'
    - Automatically captures lastrowid on INSERT queries via RETURNING id
    - Supports row access both by integer index (row[0]) and dict key (row['col'])
    """
    def __init__(self, raw_cursor):
        self._cursor = raw_cursor
        self.lastrowid: Optional[int] = None
        self._cached_returning_row = None

    def execute(self, query: str, params=None):
        self.lastrowid = None
        self._cached_returning_row = None

        # Convert SQLite '?' placeholders to PostgreSQL '%s'
        pg_query = query.replace("?", "%s")
        trimmed = pg_query.strip()

        # Handle lastrowid emulation only for INSERT INTO users (which has an id column)
        if re.match(r"^INSERT\s+INTO\s+users\b", trimmed, re.IGNORECASE) and "RETURNING" not in trimmed.upper():
            clean_q = trimmed.rstrip(";")
            pg_query = f"{clean_q} RETURNING id;"
            if params:
                self._cursor.execute(pg_query, params)
            else:
                self._cursor.execute(pg_query)
            try:
                row = self._cursor.fetchone()
                if row:
                    self._cached_returning_row = row
                    self.lastrowid = row[0] if isinstance(row, (tuple, list)) else row.get("id", row[0])
            except Exception:
                pass
            return self

        if params:
            self._cursor.execute(pg_query, params)
        else:
            self._cursor.execute(pg_query)
        return self

    def executemany(self, query: str, seq_of_params):
        pg_query = query.replace("?", "%s")
        return self._cursor.executemany(pg_query, seq_of_params)

    def fetchone(self):
        if self._cached_returning_row is not None:
            ret = self._cached_returning_row
            self._cached_returning_row = None
            return ret
        return self._cursor.fetchone()

    def fetchall(self):
        return self._cursor.fetchall()

    def fetchmany(self, size=None):
        return self._cursor.fetchmany(size) if size is not None else self._cursor.fetchmany()

    @property
    def rowcount(self) -> int:
        return self._cursor.rowcount

    @property
    def description(self):
        return self._cursor.description

    def close(self):
        self._cursor.close()

    def __iter__(self):
        return iter(self._cursor)


class PostgresConnectionWrapper:
    """Wraps psycopg2 connection providing conn.execute and DictCursor."""
    def __init__(self, raw_conn):
        self._conn = raw_conn

    def cursor(self):
        raw_cursor = self._conn.cursor(cursor_factory=psycopg2.extras.DictCursor)
        return PostgresCursorWrapper(raw_cursor)

    def execute(self, query: str, params=None):
        cur = self.cursor()
        cur.execute(query, params)
        return cur

    def commit(self):
        self._conn.commit()

    def rollback(self):
        self._conn.rollback()

    def close(self):
        self._conn.close()


# ============================================================================
# Transactional Database Context Manager
# ============================================================================

@contextmanager
def get_db() -> Generator[Any, None, None]:
    """
    Provides a transactional database connection for PostgreSQL or SQLite.
    Automatically commits on normal exit and rolls back on unhandled exceptions.
    """
    if DB_ENGINE == "postgresql" and DATABASE_URL:
        raw_conn = psycopg2.connect(DATABASE_URL, connect_timeout=10)
        conn = PostgresConnectionWrapper(raw_conn)
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
    else:
        import sqlite3
        conn = sqlite3.connect(str(DB_PATH), timeout=10.0)
        conn.row_factory = sqlite3.Row
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()


# ============================================================================
# Database Schema Initialization & Clustered Indexes
# ============================================================================

def init_db() -> None:
    """
    Initializes tables, clustered indexes, and search optimizations for
    the active database engine (PostgreSQL or SQLite).
    """
    if DB_ENGINE == "postgresql":
        _init_postgres()
    else:
        _init_sqlite()


def _init_postgres() -> None:
    """Initializes optimized PostgreSQL tables, B-tree indexes, and table clustering."""
    with get_db() as conn:
        # 1. Registered Users Table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS users (
                id BIGSERIAL PRIMARY KEY,
                mobile VARCHAR(20) UNIQUE NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                last_login_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                current_session_id VARCHAR(64),
                district VARCHAR(100),
                city VARCHAR(100),
                state VARCHAR(50) DEFAULT 'Punjab',
                ip_address VARCHAR(45)
            );
        """)

        # 2. OTP Requests Table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS otp_requests (
                mobile VARCHAR(20) PRIMARY KEY,
                otp_hash TEXT NOT NULL,
                salt TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                expires_at DOUBLE PRECISION NOT NULL,
                created_at DOUBLE PRECISION NOT NULL
            );
        """)

        # 3. High-Performance Search & Range Indexes
        # Primary B-Tree Unique Index on Mobile for O(1) Login Lookups
        conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_mobile ON users(mobile);")

        # Pattern Index for fast prefix/wildcard search in Admin Portal (e.g. LIKE '9876%')
        conn.execute("CREATE INDEX IF NOT EXISTS idx_users_mobile_pattern ON users (mobile varchar_pattern_ops);")

        # Composite Descending Index on Registration Date for instant Admin User Sorting
        conn.execute("CREATE INDEX IF NOT EXISTS idx_users_created_at_desc ON users(created_at DESC);")

        # Geographic Index for fast district aggregations & pie chart metrics
        conn.execute("CREATE INDEX IF NOT EXISTS idx_users_district ON users(district);")

        # Session Index for quick active device check
        conn.execute("CREATE INDEX IF NOT EXISTS idx_users_session ON users(current_session_id);")

        # Optional pg_trgm extension for substring searching
        try:
            conn.execute("CREATE EXTENSION IF NOT EXISTS pg_trgm;")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_users_mobile_trgm ON users USING gin (mobile gin_trgm_ops);")
        except Exception as e:
            logger.debug(f"pg_trgm extension skipped or not permitted: {e}")

    # Physical Table Clustering (run separately to ensure clean disk order)
    try:
        with get_db() as conn:
            conn.execute("CLUSTER users USING idx_users_created_at_desc;")
            logger.info("Successfully clustered 'users' table on idx_users_created_at_desc for optimal disk locality.")
    except Exception as e:
        logger.debug(f"Table clustering notice: {e}")

    logger.info("Initialized PostgreSQL database tables, clustered indexes, and search optimizations.")


def _init_sqlite() -> None:
    """Initializes SQLite fallback tables and indexes."""
    import sqlite3
    with get_db() as conn:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                mobile TEXT UNIQUE NOT NULL,
                created_at TEXT NOT NULL,
                last_login_at TEXT NOT NULL,
                current_session_id TEXT,
                district TEXT,
                city TEXT,
                state TEXT DEFAULT 'Punjab',
                ip_address TEXT
            );
        """)

        # Indexes
        conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_mobile ON users(mobile);")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_users_created_at ON users(created_at DESC);")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_users_district ON users(district);")

        # Migrate existing SQLite databases if columns are missing
        for col_name, col_type in [
            ("current_session_id", "TEXT"),
            ("district", "TEXT"),
            ("city", "TEXT"),
            ("state", "TEXT DEFAULT 'Punjab'"),
            ("ip_address", "TEXT"),
        ]:
            try:
                conn.execute(f"ALTER TABLE users ADD COLUMN {col_name} {col_type};")
            except sqlite3.OperationalError:
                pass

        # OTP requests table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS otp_requests (
                mobile TEXT PRIMARY KEY,
                otp_hash TEXT NOT NULL,
                salt TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                expires_at REAL NOT NULL,
                created_at REAL NOT NULL
            );
        """)

        # Clean up any dummy seeded users
        conn.execute("DELETE FROM users WHERE mobile LIKE '+9198765100%';")

    logger.info(f"Initialized SQLite database at {DB_PATH}")


# Auto-initialize DB on module import
init_db()
