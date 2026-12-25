-- Default address for customers, used when an order omits a drop-off point.
ALTER TABLE users ADD COLUMN lat double precision, ADD COLUMN lng double precision;
