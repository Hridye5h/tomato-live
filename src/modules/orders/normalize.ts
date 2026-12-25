type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The first of these fields that is present. */
const pick = (source: Json, ...names: string[]) => names.map((name) => source[name]).find((value) => value != null);

function toPoint(value: unknown): unknown {
  if (!isObject(value)) return undefined;
  const lat = pick(value, 'lat', 'latitude');
  const lng = pick(value, 'lng', 'lon', 'longitude');
  return lat === undefined && lng === undefined ? undefined : { lat, lng };
}

function toItem(value: unknown): unknown {
  if (!isObject(value)) return value;
  const name = pick(value, 'name', 'title', 'item_name', 'menu_item_id', 'item_id', 'id');
  return {
    name: typeof name === 'number' ? String(name) : name,
    quantity: pick(value, 'quantity', 'qty'),
    price: pick(value, 'price', 'unit_price', 'unitPrice'),
  };
}

/**
 * The brief does not define the order body, so common spellings are mapped to ours before validation.
 * This only renames fields; the schema still decides what is valid.
 */
export function normalizeOrderBody(body: unknown): unknown {
  if (!isObject(body)) return body;
  const dropField = pick(
    body, 'drop', 'drop_location', 'dropoff', 'dropoff_location', 'delivery_location', 'deliveryLocation',
    'delivery_address', 'delivery', 'location', 'address',
  );
  return {
    restaurant_id: pick(body, 'restaurant_id', 'restaurantId'),
    items: Array.isArray(body.items) ? body.items.map(toItem) : body.items,
    drop: toPoint(dropField) ?? toPoint(body) ?? toPoint({ lat: body.drop_lat, lng: body.drop_lng }),
  };
}
