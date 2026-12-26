-- Riders are ranked by how often they were offered this order, so no separate round counter is needed.
ALTER TABLE orders DROP COLUMN dispatch_round;
ALTER TABLE offers DROP COLUMN round;
CREATE INDEX offers_by_order ON offers (order_id);
