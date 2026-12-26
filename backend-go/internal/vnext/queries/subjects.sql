-- name: CreateTenant :exec
INSERT INTO tenants (tenant_id, name) VALUES ($1,$2);

-- name: CreateUser :exec
INSERT INTO users (tenant_id,user_id,role,display_name) VALUES ($1,$2,$3,$4);

-- name: GetUser :one
SELECT * FROM users WHERE tenant_id=$1 AND user_id=$2;

-- name: DisableUser :execrows
UPDATE users SET disabled_at=now() WHERE tenant_id=$1 AND user_id=$2 AND disabled_at IS NULL;

-- name: CreateAuthorizationScope :exec
INSERT INTO authorization_scopes (tenant_id,scope_id,kind,owner_id) VALUES ($1,$2,$3,$4);

-- name: CreateClass :exec
INSERT INTO classes (tenant_id,class_id,name) VALUES ($1,$2,$3);

-- name: GetClass :one
SELECT * FROM classes WHERE tenant_id=$1 AND class_id=$2;

-- name: ArchiveClass :execrows
UPDATE classes SET archived_at=now() WHERE tenant_id=$1 AND class_id=$2 AND archived_at IS NULL;

-- name: AddMember :exec
INSERT INTO memberships (tenant_id,class_id,user_id,role) VALUES ($1,$2,$3,$4);

-- name: LockActiveMember :one
SELECT m.* FROM memberships m
JOIN users u USING (tenant_id,user_id)
JOIN classes c USING (tenant_id,class_id)
WHERE m.tenant_id=$1 AND m.class_id=$2 AND m.user_id=$3
AND m.valid_from <= now() AND (m.valid_until IS NULL OR m.valid_until > now())
AND u.disabled_at IS NULL AND c.archived_at IS NULL
FOR UPDATE OF m;

-- name: EndMembership :execrows
UPDATE memberships SET valid_until=clock_timestamp(), member_version=member_version+1
WHERE tenant_id=$1 AND class_id=$2 AND user_id=$3 AND valid_from=$4
AND member_version=$5 AND valid_until IS NULL;
