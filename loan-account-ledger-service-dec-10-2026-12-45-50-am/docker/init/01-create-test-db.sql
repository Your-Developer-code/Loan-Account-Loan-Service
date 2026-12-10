SELECT 'CREATE DATABASE loan_ledger_test'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'loan_ledger_test')\gexec
