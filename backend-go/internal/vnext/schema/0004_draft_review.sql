-- Tag edits must not change the revision bound to signed panel evidence.
CREATE TABLE draft_tag_sets (
    tenant_id text, revision_id text, version integer NOT NULL,
    nodes text[] NOT NULL CHECK (cardinality(nodes)>0),
    PRIMARY KEY (tenant_id,revision_id),
    FOREIGN KEY (tenant_id,revision_id) REFERENCES question_revisions
);

CREATE VIEW review_heads AS
SELECT h.*,coalesce(t.version,h.revision_no) AS bank_version
FROM bank_heads h LEFT JOIN draft_tag_sets t USING(tenant_id,revision_id);

CREATE VIEW bank_tags AS
SELECT tenant_id,revision_id,node_id,is_primary
FROM question_tags q WHERE NOT EXISTS (
    SELECT FROM draft_tag_sets t WHERE (t.tenant_id,t.revision_id)=(q.tenant_id,q.revision_id))
UNION ALL
SELECT tenant_id,revision_id,node_id,pos=1
FROM draft_tag_sets CROSS JOIN LATERAL unnest(nodes) WITH ORDINALITY AS n(node_id,pos);
