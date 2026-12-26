CREATE TABLE assessment_details (
    tenant_id text NOT NULL,
    assessment_id text NOT NULL,
    title text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, assessment_id),
    FOREIGN KEY (tenant_id, assessment_id) REFERENCES assessments ON DELETE CASCADE
);
INSERT INTO assessment_details (tenant_id, assessment_id, title)
SELECT tenant_id, assessment_id, '未命名测评' FROM assessments;

-- Only the legacy class directory may retire classes it imported.
CREATE TABLE legacy_class_links (
    tenant_id text NOT NULL,
    class_id text NOT NULL,
    PRIMARY KEY (tenant_id, class_id),
    FOREIGN KEY (tenant_id, class_id) REFERENCES classes ON DELETE CASCADE
);
