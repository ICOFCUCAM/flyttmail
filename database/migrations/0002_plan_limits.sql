-- Plan limits that 0001 left empty: daily caps, request rate and domain allowance (WP 1.1).
--
-- Monthly allowances are plan §9.1's, set in 0001. The daily caps, rates and domain counts below are the
-- prototype's values (prototype/src/config.ts), with Scale filled in between Business and Enterprise. All are
-- PROPOSED until B-01 validates them against real costs; change them in a new migration, never here.
-- NULL means no limit of that kind (Enterprise allowances are set per contract).
SET search_path = flyttmail, pg_temp;

UPDATE plans SET daily_emails = 100,     rate_per_second = 2,   max_domains = 1    WHERE id = 'free';
UPDATE plans SET daily_emails = 5000,    rate_per_second = 10,  max_domains = 10   WHERE id = 'developer';
UPDATE plans SET daily_emails = 50000,   rate_per_second = 25,  max_domains = 50   WHERE id = 'business';
UPDATE plans SET daily_emails = 100000,  rate_per_second = 50,  max_domains = 200  WHERE id = 'scale';
UPDATE plans SET daily_emails = NULL,    rate_per_second = 100, max_domains = NULL WHERE id = 'enterprise';

-- Every plan has a request rate: the API's rate limiter needs one.
ALTER TABLE plans ALTER COLUMN rate_per_second SET DEFAULT 2;
UPDATE plans SET rate_per_second = 2 WHERE rate_per_second IS NULL;
ALTER TABLE plans ALTER COLUMN rate_per_second SET NOT NULL;
