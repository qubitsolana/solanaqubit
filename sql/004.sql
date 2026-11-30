BEGIN;
CREATE TABLE quantum_sponsor_days (
  day date NOT NULL,
  kind text NOT NULL CHECK (kind IN ('enroll','recover')),
  reserved numeric(20,0) NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  PRIMARY KEY(day,kind)
);
CREATE TABLE quantum_sponsor_plans (
  plan_id uuid PRIMARY KEY REFERENCES quantum_plans(id),
  day date NOT NULL,
  kind text NOT NULL CHECK (kind IN ('enroll','recover')),
  reserved numeric(20,0) NOT NULL CHECK (reserved > 0),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMIT;
