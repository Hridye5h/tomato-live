import { z } from 'zod';

export const latSchema = z.number().min(-90).max(90);
export const lngSchema = z.number().min(-180).max(180);
export const pointSchema = z.object({ lat: latSchema, lng: lngSchema });
export type Point = z.infer<typeof pointSchema>;

const METRES_PER_DEGREE = 111_320;

/** A random point at most `radiusM` metres from the centre, spread evenly over the area. */
export function randomPointNear(center: Point, radiusM: number): Point {
  const distance = radiusM * Math.sqrt(Math.random());
  const angle = Math.random() * 2 * Math.PI;
  // A degree of longitude gets shorter away from the equator.
  const lngScale = Math.max(Math.cos((center.lat * Math.PI) / 180), 0.01);
  const lat = center.lat + (distance * Math.cos(angle)) / METRES_PER_DEGREE;
  const lng = center.lng + (distance * Math.sin(angle)) / (METRES_PER_DEGREE * lngScale);
  return { lat: Math.min(90, Math.max(-90, lat)), lng: ((lng + 540) % 360) - 180 };
}

const EARTH_RADIUS_M = 6_371_000;
const ROAD_FACTOR = 1.3; // roads are longer than a straight line
const RIDER_SPEED_MPS = 20 / 3.6;

/** Straight-line distance in metres. */
export function distanceMeters(a: Point, b: Point): number {
  const rad = (degrees: number) => (degrees * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function travelSeconds(a: Point, b: Point): number {
  return (distanceMeters(a, b) * ROAD_FACTOR) / RIDER_SPEED_MPS;
}
