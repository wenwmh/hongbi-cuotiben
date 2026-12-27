-- CREATE DATABASE must run outside a transaction. Serialize concurrent upgrades.
SELECT pg_advisory_lock(44221924);
SELECT 'CREATE DATABASE hongbi_vnext OWNER hongbi TEMPLATE template0'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'hongbi_vnext')
\gexec
SELECT pg_advisory_unlock(44221924);
