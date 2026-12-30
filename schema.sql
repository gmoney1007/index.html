-- Menca Stone & Restoration — reviews + videos database (Cloudflare D1)
-- Run once in: Cloudflare dashboard → Storage & Databases → D1 → menca-db → Console.
-- Safe to run again: it only creates what's missing.

CREATE TABLE IF NOT EXISTS reviews (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  status       TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','hidden')),
  name         TEXT    NOT NULL,
  company      TEXT,
  location     TEXT,
  rating       INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  body         TEXT    NOT NULL,           -- exactly what the customer wrote (never shown if public_body is set)
  public_body  TEXT,                       -- optional edited copy, e.g. a phone number removed
  service      TEXT,
  project_id   TEXT,                       -- stable gallery project id, e.g. 'kitchen-countertop-refinish'
  email        TEXT    NOT NULL,           -- private: only visible in the admin page
  ip_hash      TEXT,                       -- one-way hash, used only for rate limiting
  flags        TEXT,                       -- auto-detected: contact_info, link
  response     TEXT,                       -- public reply from Menca
  response_at  TEXT,
  approved_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_reviews_status ON reviews (status, created_at);
CREATE INDEX IF NOT EXISTS idx_reviews_project ON reviews (project_id);

CREATE TABLE IF NOT EXISTS videos (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  status       TEXT    NOT NULL DEFAULT 'published' CHECK (status IN ('published','hidden')),
  title        TEXT    NOT NULL,
  description  TEXT,
  location     TEXT,
  service      TEXT,
  video_url    TEXT    NOT NULL,           -- /media/videos/… (uploaded) or a full https:// link
  poster_url   TEXT,                       -- thumbnail image
  orientation  TEXT    NOT NULL DEFAULT 'landscape' CHECK (orientation IN ('landscape','portrait','square')),
  project_id   TEXT,
  featured     INTEGER NOT NULL DEFAULT 0,
  sort         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_videos_status ON videos (status, featured, sort);

CREATE TABLE IF NOT EXISTS attempts (
  kind TEXT    NOT NULL,                   -- 'review' | 'login_fail'
  key  TEXT    NOT NULL,                   -- hashed visitor id
  at   INTEGER NOT NULL                    -- unix seconds
);
CREATE INDEX IF NOT EXISTS idx_attempts ON attempts (kind, key, at);
