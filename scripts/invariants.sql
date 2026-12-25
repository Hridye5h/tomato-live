-- Every query here must return no rows, at any moment. Tests and the simulator run this file.

-- load must equal open offers + undelivered orders
SELECT r.id FROM riders r
WHERE r.load <> (SELECT count(*) FROM offers o WHERE o.rider_id = r.id AND o.status = 'OFFERED')
              + (SELECT count(*) FROM orders x WHERE x.rider_id = r.id AND x.status IN ('READY','PICKED_UP'));

-- no order accepted by two riders
SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1;
