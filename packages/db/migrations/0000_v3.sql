CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE users (
  id text PRIMARY KEY, username text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9_.-]{3,64}$'), role text NOT NULL CHECK(role IN ('admin','teacher','student')),
  password_hash text NOT NULL, auth_version integer NOT NULL DEFAULT 1, disabled boolean NOT NULL DEFAULT false, prefs jsonb NOT NULL, created_at timestamptz NOT NULL
);
CREATE TABLE sessions (
  id text PRIMARY KEY, user_id text NOT NULL REFERENCES users ON DELETE CASCADE, auth_version integer NOT NULL, expires_at timestamptz NOT NULL
);
CREATE TABLE providers (
  id text PRIMARY KEY, owner_id text NOT NULL REFERENCES users ON DELETE CASCADE, name text NOT NULL, api text NOT NULL CHECK(api IN ('openai-completions','openai-responses','anthropic-messages','google-generative-ai')), base_url text NOT NULL, model text NOT NULL, thinking text NOT NULL DEFAULT 'off' CHECK(thinking IN ('off','minimal','low','medium','high','xhigh')), embedding_model text,
  encrypted_key text NOT NULL, shared boolean NOT NULL DEFAULT false, input_cost double precision NOT NULL DEFAULT 0, output_cost double precision NOT NULL DEFAULT 0, created_at timestamptz NOT NULL
);
CREATE TABLE classes (
  id text PRIMARY KEY, owner_id text NOT NULL REFERENCES users ON DELETE CASCADE, name text NOT NULL, code text NOT NULL UNIQUE CHECK(code ~ '^[0-9]{6}$'), created_at timestamptz NOT NULL
);
CREATE TABLE memberships (
  id text PRIMARY KEY, class_id text NOT NULL REFERENCES classes ON DELETE CASCADE, student_id text NOT NULL REFERENCES users ON DELETE CASCADE, joined_at timestamptz NOT NULL, UNIQUE(class_id,student_id)
);
CREATE TABLE papers (
  id text PRIMARY KEY, owner_id text NOT NULL REFERENCES users ON DELETE CASCADE, title text NOT NULL, subject text NOT NULL DEFAULT '', source_files jsonb NOT NULL, answer_files jsonb NOT NULL DEFAULT '[]', page_count integer NOT NULL DEFAULT 0,
  status text NOT NULL CHECK(status IN ('queued','extracting','done','failed')), progress_text text NOT NULL DEFAULT '', error text, full_latex text NOT NULL DEFAULT '', created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
);
CREATE TABLE paper_questions (
  id text PRIMARY KEY, paper_id text NOT NULL REFERENCES papers ON DELETE CASCADE, owner_id text NOT NULL REFERENCES users ON DELETE CASCADE, order_index integer NOT NULL, no text NOT NULL, kind text NOT NULL CHECK(kind IN ('choice','boolean','fill','written')), max_score double precision NOT NULL DEFAULT 5,
  stem_latex text NOT NULL, options_json jsonb NOT NULL DEFAULT '[]', answer_latex text NOT NULL DEFAULT '', analysis_latex text NOT NULL DEFAULT '', figure_svg text, figure_tikz text, figure_caption text, knowledge_points jsonb NOT NULL DEFAULT '[]', normalized_text text NOT NULL DEFAULT '', embedding vector(1536), created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL, UNIQUE(paper_id,no)
);
CREATE INDEX paper_questions_embedding_idx ON paper_questions USING hnsw (embedding vector_cosine_ops);
CREATE TABLE batches (
  id text PRIMARY KEY, owner_id text NOT NULL REFERENCES users ON DELETE CASCADE, title text NOT NULL, class_id text REFERENCES classes ON DELETE SET NULL, paper_id text REFERENCES papers ON DELETE SET NULL, provider_id text REFERENCES providers ON DELETE SET NULL,
  reference_text text NOT NULL DEFAULT '', reference_files jsonb NOT NULL DEFAULT '[]', instructions text NOT NULL DEFAULT '', published boolean NOT NULL DEFAULT false, show_answers boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL
);
CREATE TABLE submissions (
  id text PRIMARY KEY, batch_id text NOT NULL REFERENCES batches ON DELETE CASCADE, student_id text REFERENCES users ON DELETE SET NULL, label text NOT NULL, source_files jsonb NOT NULL, page_count integer NOT NULL DEFAULT 0,
  status text NOT NULL CHECK(status IN ('queued','grading','done','failed')), progress_text text NOT NULL DEFAULT '', error text, total_score double precision, max_score double precision, needs_review_count integer NOT NULL DEFAULT 0, export_key text, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
);
CREATE INDEX submissions_batch_idx ON submissions(batch_id);
CREATE TABLE question_results (
  id text PRIMARY KEY, submission_id text NOT NULL REFERENCES submissions ON DELETE CASCADE, paper_question_id text REFERENCES paper_questions ON DELETE SET NULL, order_index integer NOT NULL, question_no text NOT NULL, page integer NOT NULL DEFAULT 1, anchor_y double precision CHECK(anchor_y BETWEEN 0 AND 1000),
  verdict text NOT NULL CHECK(verdict IN ('correct','partial','wrong','blank','review')), score double precision, max_score double precision NOT NULL, status text NOT NULL CHECK(status IN ('ok','needs_review','regrading')), student_answer_latex text NOT NULL DEFAULT '', comment text NOT NULL DEFAULT '', wrong_excerpt_latex text, teacher_overridden boolean NOT NULL DEFAULT false, ai_meta jsonb, updated_at timestamptz NOT NULL, UNIQUE(submission_id,question_no)
);
CREATE TABLE topics (id text PRIMARY KEY, owner_id text NOT NULL REFERENCES users ON DELETE CASCADE, title text NOT NULL, created_at timestamptz NOT NULL);
CREATE TABLE mistakes (
  id text PRIMARY KEY, owner_id text NOT NULL REFERENCES users ON DELETE CASCADE, question_result_id text UNIQUE REFERENCES question_results ON DELETE SET NULL, paper_question_id text REFERENCES paper_questions ON DELETE SET NULL, title text NOT NULL, stem_latex text NOT NULL, student_wrong_latex text NOT NULL DEFAULT '', analysis_latex text NOT NULL DEFAULT '', figure_svg text, topic_ids jsonb NOT NULL DEFAULT '[]', favorite boolean NOT NULL DEFAULT false, corrections jsonb NOT NULL DEFAULT '[]', normalized_text text NOT NULL DEFAULT '', embedding vector(1536), created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
);
CREATE INDEX mistakes_embedding_idx ON mistakes USING hnsw (embedding vector_cosine_ops);
