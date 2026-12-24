
const ROAD_DISTANCE_FACTOR = 1.3;
const AVERAGE_CITY_SPEED_KMH = 20;

export interface Coordinates {
  latitude: number;
  longitude: number;
}

export interface DeliveryEta {
  straightLineDistanceMeters: number;
  estimatedRoadDistanceMeters: number;
  estimatedMinutes: number;
  estimatedArrivalAt: string;
  method: "HAVERSINE_ESTIMATE";
}

function validateCoordinates(
  coordinates: Coordinates,
  label: string,
): void {
  const { latitude, longitude } = coordinates;

  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    throw new Error(`Invalid ${label} coordinates`);
  }
}

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

export function calculateDeliveryEta(
  rider: Coordinates,
  destination: Coordinates,
  now: Date = new Date(),
): DeliveryEta {
  validateCoordinates(rider, "rider");
  validateCoordinates(destination, "destination");

  if (Number.isNaN(now.getTime())) {
    throw new Error("Invalid ETA reference time");
  }

  const earthRadiusMeters = 6_371_000;

  const latitudeDifference = toRadians(
    destination.latitude - rider.latitude,
  );

  const longitudeDifference = toRadians(
    destination.longitude - rider.longitude,
  );

  const riderLatitude = toRadians(rider.latitude);
  const destinationLatitude = toRadians(destination.latitude);

  const haversine =
    Math.sin(latitudeDifference / 2) ** 2 +
    Math.cos(riderLatitude) *
      Math.cos(destinationLatitude) *
      Math.sin(longitudeDifference / 2) ** 2;

  const calculatedDistanceMeters =
    2 *
    earthRadiusMeters *
    Math.asin(Math.sqrt(Math.min(1, haversine)));

  // Eliminate negligible floating-point noise at effectively zero distance.
  const straightLineDistanceMeters =
    calculatedDistanceMeters < 1e-6
      ? 0
      : calculatedDistanceMeters;

  const estimatedRoadDistanceMeters =
    straightLineDistanceMeters * ROAD_DISTANCE_FACTOR;

  const distanceKm = estimatedRoadDistanceMeters / 1000;

  const estimatedMinutes =
    distanceKm === 0
      ? 0
      : Math.ceil(
          (distanceKm / AVERAGE_CITY_SPEED_KMH) * 60,
        );

  const estimatedArrivalAt = new Date(
    now.getTime() + estimatedMinutes * 60_000,
  ).toISOString();

  return {
    straightLineDistanceMeters: Math.round(
      straightLineDistanceMeters,
    ),
    estimatedRoadDistanceMeters: Math.round(
      estimatedRoadDistanceMeters,
    ),
    estimatedMinutes,
    estimatedArrivalAt,
    method: "HAVERSINE_ESTIMATE",
  };
}
