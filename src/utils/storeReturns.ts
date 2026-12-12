// The returns of an order as a JSON array (newest first, each with its lines), for any query that
// selects store_orders under the given alias. Null when the order has no returns.
export const ORDER_RETURNS_SQL = (orderAlias: string) => `(
  SELECT JSON_AGG(r_json ORDER BY r_json.created_at DESC)
  FROM (
    SELECT r.*,
           (SELECT JSON_AGG(ri.*) FROM store_return_items ri WHERE ri.return_id = r.id) AS items
    FROM store_returns r
    WHERE r.order_id = ${orderAlias}.id
  ) r_json
)`;
