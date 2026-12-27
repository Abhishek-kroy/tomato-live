-- Whether an offer was made with the wider surge radius, so it can be seen in the rider's offer list.
ALTER TABLE offers ADD COLUMN surge boolean NOT NULL DEFAULT false;
