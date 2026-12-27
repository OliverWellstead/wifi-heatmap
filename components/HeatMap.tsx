'use client';

import { memo, useEffect, useRef, useState, type FormEvent } from 'react';
import 'leaflet/dist/leaflet.css';
import type { ImageOverlay, LayerGroup, Map as LeafletMap, Marker } from 'leaflet';
import { gradeOf, qualityColor, qualityGradient, qualityRgb } from '@/lib/quality';
import { timeAgo } from '@/lib/format';
import { loadLandMask, type LandMask } from '@/lib/land';
import type { SnapshotPoint } from '@/lib/types';
import { getApproxLocation, locationErrorMessage, type Coords } from '@/lib/measure';

type Bounds = { west: number; east: number; north: number; south: number };
type PlaceAnchor = { lat: number; lng: number; label: string };

const MAX_LAT = 85.05112878;
// A fully transparent 1x1 PNG (alpha 0).
const TRANSPARENT =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

// Colour for each whole quality value.
const QUALITY_LUT = Array.from({ length: 101 }, (_, q) => qualityRgb(q));
// Local linear trend (quality change per km east and north) at each test.
type Trend = { east: number; north: number };
const TREND_CACHE = new WeakMap<SnapshotPoint[], Map<SnapshotPoint, Trend>>();
const TREND_NEIGHBORS = 10;
// Cap on the local trend so one odd pair of tests cannot swing far away.
const MAX_TREND = 12;

/**
 * Fits a linear trend around a test from its nearest tested points, anchored to
 * the test's own quality. It gives the local rate at which quality gets better
 * or worse with distance, and it extends that rate outside the sampled area.
 */
function fitTrend(point: SnapshotPoint, points: SnapshotPoint[]): Trend {
  if ((point.k ?? 'test') !== 'test') return { east: 0, north: 0 };
  const cosLat = Math.cos((point.lat * Math.PI) / 180);
  const nearby: { d: number; dx: number; dy: number; q: number }[] = [];
  for (const other of points) {
    if (other === point || (other.k ?? 'test') !== 'test') continue;
    const dx = (other.lng - point.lng) * 111.32 * cosLat;
    const dy = (other.lat - point.lat) * 110.574;
    const d = Math.hypot(dx, dy);
    if (d < 0.05 || d > 60) continue;
    nearby.push({ d, dx, dy, q: other.q });
  }
  if (nearby.length < 3) return { east: 0, north: 0 };
  nearby.sort((a, b) => a.d - b.d);
  const close = nearby.slice(0, TREND_NEIGHBORS);
  const bandwidth = Math.max(1.5, close[close.length - 1].d * 1.1);

  let wSum = 0;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  let sqx = 0;
  let sqy = 0;
  for (const n of close) {
    const u = n.d / bandwidth;
    if (u >= 1) continue;
    const w = (1 - u * u * u) ** 3;
    const dq = n.q - point.q;
    wSum += w;
    sxx += w * n.dx * n.dx;
    sxy += w * n.dx * n.dy;
    syy += w * n.dy * n.dy;
    sqx += w * dq * n.dx;
    sqy += w * dq * n.dy;
  }
  if (wSum <= 0) return { east: 0, north: 0 };
  // Small ridge keeps a straight-line run of tests from making a wild slope.
  const ridge = 0.05 * wSum * bandwidth * bandwidth;
  const a = sxx + ridge;
  const b = sxy;
  const d = syy + ridge;
  const det = a * d - b * b;
  if (Math.abs(det) < 1e-9) return { east: 0, north: 0 };
  let east = (d * sqx - b * sqy) / det;
  let north = (a * sqy - b * sqx) / det;
  const size = Math.hypot(east, north);
  if (size > MAX_TREND) {
    east *= MAX_TREND / size;
    north *= MAX_TREND / size;
  }
  return { east, north };
}

// Trends are kept per point list so panning does not refit them.
function trendsFor(points: SnapshotPoint[]): Map<SnapshotPoint, Trend> {
  let trends = TREND_CACHE.get(points);
  if (!trends) {
    trends = new Map();
    for (const point of points) {
      trends.set(point, fitTrend(point, points));
    }
    TREND_CACHE.set(points, trends);
  }
  return trends;
}

function mercatorY(lat: number): number {
  const clamped = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
  const radians = (clamped * Math.PI) / 180;
  return Math.log(Math.tan(Math.PI / 4 + radians / 2));
}

/**
 * Paints an average-quality field into a small grid and lets the browser
 * smooth it while stretching the image over the current map bounds.
 * Pixels over water are left empty so the heat stays on land.
 */
const HEAT_WIDTH = 288;

/**
 * Paints an average-quality field into a small grid. The browser smooths it
 * while it is stretched over the map, then the land shapes clip it.
 */
function buildHeatCanvas(
  points: SnapshotPoint[],
  bounds: Bounds,
  width: number,
  height: number,
): HTMLCanvasElement | null {
  const northY = mercatorY(bounds.north);
  const southY = mercatorY(bounds.south);
  const spanY = northY - southY;
  const spanX = bounds.east - bounds.west;
  if (spanX <= 0 || spanY <= 0) return null;

  const weights = new Float32Array(width * height);
  const reds = new Float32Array(width * height);
  const greens = new Float32Array(width * height);
  const blues = new Float32Array(width * height);
  const qualities = new Float32Array(width * height);
  const peaks = new Float32Array(width * height);

  const KM_PER_DEG_LAT = 110.574;
  const KM_PER_DEG_LNG = 111.32;
  const DEG_TO_RAD = Math.PI / 180;
  const REACH = 2.6;
  const REACH_SQ = REACH * REACH;
  // Influence below this value is outside the circular reach.
  const CUT = Math.exp(-REACH_SQ / 2.4);
  // A wider brush than the stored radius closes gaps between tests on long roads.
  const SPREAD = 2.4;
  const expX = new Float32Array(width);
  const expY = new Float32Array(height);
  const trends = trendsFor(points);

  for (const point of points) {
    let lng = point.lng;
    while (lng < bounds.west) lng += 360;
    while (lng > bounds.east) lng -= 360;

    const x = ((lng - bounds.west) / spanX) * width;
    const y = ((northY - mercatorY(point.lat)) / spanY) * height;

    // Wi-Fi tests use the quality ramp; no-signal marks and mobile-only checks are grey.
    const kind = point.k ?? 'test';
    const [greyRed, greyGreen, greyBlue] =
      kind === 'nosignal' ? [42, 46, 54] : [126, 132, 141];
    const trend = kind === 'test' ? trends.get(point) : undefined;

    // Radius follows how far the device moved since the last test (2–10 km).
    // Good Wi-Fi spreads a little wider so the best places stand out.
    const goodBoost =
      kind === 'test' ? 1 + 0.8 * Math.max(0, Math.min(1, (point.q - 55) / 45)) : 1;
    const radiusKm =
      Math.min(10, Math.max(2, Number.isFinite(point.r) ? point.r : 2)) * SPREAD * goodBoost;
    const cosLat = Math.max(0.05, Math.cos(point.lat * DEG_TO_RAD));
    const kmPerPxX = (spanX / width) * KM_PER_DEG_LNG * cosLat;
    const kmPerPxY = (spanY / height) * cosLat * (180 / Math.PI) * KM_PER_DEG_LAT;
    const rx = Math.max(0.35, radiusKm / kmPerPxX);
    const ry = Math.max(0.35, radiusKm / kmPerPxY);
    const boxX = Math.ceil(rx * REACH);
    const boxY = Math.ceil(ry * REACH);

    if (x + boxX < 0 || x - boxX > width - 1 || y + boxY < 0 || y - boxY > height - 1) continue;

    // Each location counts once. Tests at the same spot are already averaged
    // into the point, so more tests must not make the colour stronger.
    const x0 = Math.max(0, Math.floor(x - boxX));
    const x1 = Math.min(width - 1, Math.ceil(x + boxX));
    const y0 = Math.max(0, Math.floor(y - boxY));
    const y1 = Math.min(height - 1, Math.ceil(y + boxY));

    // The Gaussian is separable, so compute it per column and per row only.
    for (let px = x0; px <= x1; px++) {
      const nx = (px - x) / rx;
      const nxSq = nx * nx;
      expX[px] = nxSq > REACH_SQ ? 0 : Math.exp(-nxSq / 2.4);
    }
    for (let py = y0; py <= y1; py++) {
      const ny = (py - y) / ry;
      const nySq = ny * ny;
      expY[py] = nySq > REACH_SQ ? 0 : Math.exp(-nySq / 2.4);
    }

    const eastRate = trend?.east ?? 0;
    const northRate = trend?.north ?? 0;
    for (let py = y0; py <= y1; py++) {
      const fy = expY[py];
      if (fy <= CUT) continue;
      const row = py * width;
      const dyKm = (py - y) * kmPerPxY;
      const baseQuality = Math.max(0, Math.min(100, point.q + northRate * dyKm));
      for (let px = x0; px <= x1; px++) {
        const influence = expX[px] * fy;
        if (influence <= CUT) continue;
        const index = row + px;
        let red: number;
        let green: number;
        let blue: number;
        let quality = 0;
        if (kind === 'test') {
          // Extrapolate the local trend from this test to this pixel.
          const dxKm = (px - x) * kmPerPxX;
          quality = Math.max(0, Math.min(100, baseQuality + eastRate * dxKm));
          [red, green, blue] = QUALITY_LUT[Math.round(quality)];
        } else {
          red = greyRed;
          green = greyGreen;
          blue = greyBlue;
        }
        weights[index] += influence;
        reds[index] += influence * red;
        greens[index] += influence * green;
        blues[index] += influence * blue;
        qualities[index] += influence * quality;
        if (influence > peaks[index]) peaks[index] = influence;
      }
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return null;

  const image = context.createImageData(width, height);
  const data = image.data;

  for (let py = 0; py < height; py++) {
    const row = py * width;
    for (let px = 0; px < width; px++) {
      const index = row + px;
      const weight = weights[index];
      if (weight < 0.035) continue;
      const red = Math.round(reds[index] / weight);
      const green = Math.round(greens[index] / weight);
      const blue = Math.round(blues[index] / weight);
      // Opacity comes from the nearest location only, not from the test count.
      // Good Wi-Fi gets a stronger colour so it stands out from weak spots.
      const avgQuality = Math.max(0, Math.min(100, qualities[index] / weight));
      const qualityBoost = 0.75 + 1.0 * (avgQuality / 100);
      const alpha = Math.min(1, (1 - Math.exp(-1.35 * peaks[index])) * qualityBoost) * 255;
      const offset = index * 4;
      data[offset] = Math.max(0, Math.min(255, red));
      data[offset + 1] = Math.max(0, Math.min(255, green));
      data[offset + 2] = Math.max(0, Math.min(255, blue));
      data[offset + 3] = Math.round(alpha);
    }
  }

  context.putImageData(image, 0, 0);
  return canvas;
}

type ClipCache = { current: { key: string; canvas: HTMLCanvasElement } | null };

function buildHeatUrl(
  points: SnapshotPoint[],
  bounds: Bounds,
  size: { x: number; y: number },
  mask: LandMask | null,
  clipCache: ClipCache,
): string {
  const spanX = bounds.east - bounds.west;
  const spanY = mercatorY(bounds.north) - mercatorY(bounds.south);
  if (spanX <= 0 || spanY <= 0) return TRANSPARENT;

  // The overlay covers the map plus its padding (1.5x the screen size), so its
  // pixel aspect ratio is the same as the map view.
  const aspect = size.y / Math.max(1, size.x);
  const lowHeight = Math.max(64, Math.min(360, Math.round(HEAT_WIDTH * aspect)));
  const heat = buildHeatCanvas(points, bounds, HEAT_WIDTH, lowHeight);
  if (!heat) return TRANSPARENT;

  const dpr = typeof window === 'undefined' ? 1 : Math.min(1.5, window.devicePixelRatio || 1);
  const outWidth = Math.max(1, Math.min(1600, Math.round(size.x * 1.5 * dpr)));
  const outHeight = Math.max(1, Math.round(outWidth * aspect));
  const out = document.createElement('canvas');
  out.width = outWidth;
  out.height = outHeight;
  const context = out.getContext('2d');
  if (!context) return TRANSPARENT;
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(heat, 0, 0, outWidth, outHeight);

  // Clip the heat to the exact land shapes at full overlay resolution.
  if (mask) {
    const key = `${bounds.west},${bounds.east},${bounds.north},${bounds.south},${outWidth},${outHeight}`;
    if (clipCache.current?.key !== key) {
      const clip = document.createElement('canvas');
      clip.width = outWidth;
      clip.height = outHeight;
      const clipContext = clip.getContext('2d');
      if (clipContext) {
        mask.paint(clipContext, { ...bounds, width: outWidth, height: outHeight });
        clipCache.current = { key, canvas: clip };
      } else {
        clipCache.current = null;
      }
    }
    if (clipCache.current) {
      context.globalCompositeOperation = 'destination-in';
      context.drawImage(clipCache.current.canvas, 0, 0);
      context.globalCompositeOperation = 'source-over';
    }
  }

  return out.toDataURL('image/png');
}

function distanceKm(latA: number, lngA: number, latB: number, lngB: number): number {
  const rad = Math.PI / 180;
  const dLat = (latB - latA) * rad;
  const dLng = (lngB - lngA) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(latA * rad) * Math.cos(latB * rad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

/**
 * Finds the middle of the best Wi-Fi area: the best tested point, moved to the
 * weighted centre of the good tests around it.
 */
function findGoodSpot(points: SnapshotPoint[]): { lat: number; lng: number } | null {
  const good = points.filter((point) => (point.k ?? 'test') === 'test' && point.q > 0);
  if (good.length === 0) {
    return points.length > 0 ? { lat: points[0].lat, lng: points[0].lng } : null;
  }
  let best = good[0];
  let bestScore = -1;
  for (const point of good) {
    // Highest quality wins; repeat tests at the same place break close ties.
    const score = point.q + 2 * Math.log2(1 + Math.max(0, point.n));
    if (score > bestScore) {
      bestScore = score;
      best = point;
    }
  }
  return { lat: best.lat, lng: best.lng };
}

function popupHtml(point: SnapshotPoint): string {
  const kind = point.k ?? 'test';
  if (kind !== 'test') {
    const checks = `${point.n} check${point.n === 1 ? '' : 's'}`;
    const title = kind === 'nosignal' ? 'No connection' : 'No Wi-Fi here';
    const detail = kind === 'nosignal' ? 'No internet at this place' : 'Mobile data only — no Wi-Fi';
    const color = kind === 'nosignal' ? '#2a2e36' : '#7e848d';
    return `<div class="map-pop">
    <div class="map-pop-top"><span class="map-pop-dot" style="background:${color}"></span><strong>${title}</strong></div>
    <div class="map-pop-meta">${detail} · ${checks}</div>
    <div class="map-pop-time">${timeAgo(point.ts)}</div>
  </div>`;
  }
  const grade = gradeOf(point.q);
  const tests = `${point.n} test${point.n === 1 ? '' : 's'}`;
  return `<div class="map-pop">
    <div class="map-pop-top"><span class="map-pop-dot" style="background:${grade.color}"></span><strong>${grade.label}</strong><span class="map-pop-score">${point.q}/100</span></div>
    <div class="map-pop-meta">${tests} · ${point.d} Mbps · ${point.l} ms</div>
    <div class="map-pop-time">${timeAgo(point.ts)}</div>
  </div>`;
}

function HeatMap({
  points,
  me,
  loading = false,
  focusKey,
}: {
  points: SnapshotPoint[];
  me: Coords | null;
  loading?: boolean;
  focusKey: number | null;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<LeafletMap | null>(null);
  const leafletRef = useRef<typeof import('leaflet') | null>(null);
  const searchMarkerRef = useRef<Marker | null>(null);
  const redrawRef = useRef<() => void>(() => {});
  const pointsRef = useRef(points);
  const showPointsRef = useRef(true);
  const meRef = useRef<Coords | null>(me);
  const focusRef = useRef<number | null>(null);
  const focusKeyRef = useRef<number | null>(focusKey);
  const hadPointsRef = useRef(false);
  const landRef = useRef<LandMask | null>(null);
  const clipCacheRef = useRef<{ key: string; canvas: HTMLCanvasElement } | null>(null);
  const [showPoints, setShowPoints] = useState(true);
  const [ownPos, setOwnPos] = useState<Coords | null>(null);
  const [locating, setLocating] = useState(false);
  const [locMsg, setLocMsg] = useState('');
  const myPos = ownPos ?? me;

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PlaceAnchor[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchMsg, setSearchMsg] = useState('');
  const [selected, setSelected] = useState<PlaceAnchor | null>(null);
  const [mapReady, setMapReady] = useState(false);

  // A pin marks the place found by the search box.
  useEffect(() => {
    const L = leafletRef.current;
    const map = mapRef.current;
    if (searchMarkerRef.current) {
      map?.removeLayer(searchMarkerRef.current);
      searchMarkerRef.current = null;
    }
    if (!mapReady || !L || !map || !selected) return;
    searchMarkerRef.current = L.marker([selected.lat, selected.lng], {
      interactive: false,
      zIndexOffset: 800,
      icon: L.divIcon({
        className: 'search-marker',
        html: '<span class="search-pin"></span>',
        iconSize: [22, 22],
        iconAnchor: [11, 11],
      }),
    }).addTo(map);
  }, [selected, mapReady]);

  // A position from the next shared test replaces the one the button found.
  useEffect(() => {
    setOwnPos(null);
  }, [me]);

  // The Points toggle is remembered on this device.
  useEffect(() => {
    try {
      if (localStorage.getItem('signal.points.v1') === 'off') setShowPoints(false);
    } catch {
      /* storage is unavailable */
    }
  }, []);

  useEffect(() => {
    showPointsRef.current = showPoints;
    redrawRef.current();
  }, [showPoints]);

  const togglePoints = () => {
    setShowPoints((current) => {
      const next = !current;
      try {
        localStorage.setItem('signal.points.v1', next ? 'on' : 'off');
      } catch {
        /* storage is unavailable */
      }
      return next;
    });
  };

  useEffect(() => {
    let disposed = false;
    let map: LeafletMap | null = null;
    let observer: ResizeObserver | null = null;
    let debounce: number | null = null;

    const boot = async () => {
      const L = (await import('leaflet')).default;
      if (disposed || !hostRef.current) return;

      map = L.map(hostRef.current, {
        center: [22, 10],
        zoom: 2,
        minZoom: 2,
        maxZoom: 19,
        zoomControl: false,
        attributionControl: false,
        worldCopyJump: true,
        preferCanvas: true,
        zoomSnap: 0.5,
        zoomDelta: 0.75,
        maxBoundsViscosity: 0.5,
      });
      mapRef.current = map;
      leafletRef.current = L;
      setMapReady(true);

      // Plain OpenStreetMap tiles: no account, no API key.
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution:
          '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      }).addTo(map);

      L.control.zoom({ position: 'bottomright', zoomInTitle: 'Zoom in', zoomOutTitle: 'Zoom out' }).addTo(map);
      L.control.attribution({ position: 'bottomright', prefix: false }).addTo(map);

      const overlay: ImageOverlay = L.imageOverlay(TRANSPARENT, map.getBounds(), {
        opacity: 0.93,
        interactive: false,
        className: 'signal-heat',
      }).addTo(map);

      const markerLayer: LayerGroup = L.layerGroup().addTo(map);
      let meMarker: Marker | null = null;

      const redraw = () => {
        if (!map || disposed) return;
        const size = map.getSize();
        if (size.x === 0 || size.y === 0) return;

        const allPoints = pointsRef.current;
        const padded = map.getBounds().pad(0.25);
        const bounds: Bounds = {
          west: padded.getWest(),
          east: padded.getEast(),
          north: Math.min(MAX_LAT, padded.getNorth()),
          south: Math.max(-MAX_LAT, padded.getSouth()),
        };

        const mask = landRef.current;
        overlay.setBounds(padded);
        overlay.setUrl(
          allPoints.length > 0
            ? buildHeatUrl(allPoints, bounds, size, mask, clipCacheRef)
            : TRANSPARENT,
        );

        markerLayer.clearLayers();
        // Dots only show when zoomed in; far out the heat alone is shown.
        if (showPointsRef.current && map.getZoom() >= 6 && allPoints.length > 0) {
          for (const point of allPoints.slice(0, 700)) {
            if (!padded.contains([point.lat, point.lng])) continue;
            const kind = point.k ?? 'test';
            const color =
              kind === 'test'
                ? qualityColor(point.q)
                : kind === 'nosignal'
                  ? '#2a2e36'
                  : '#7e848d';
            L.circleMarker([point.lat, point.lng], {
              radius: 4 + Math.min(3.4, Math.log2(1 + point.n)),
              color: '#ffffff',
              weight: 1.5,
              opacity: 0.95,
              fillColor: color,
              fillOpacity: 0.95,
            })
              .bindPopup(popupHtml(point), { closeButton: false, maxWidth: 240 })
              .addTo(markerLayer);
          }
        }

        if (meMarker) {
          map.removeLayer(meMarker);
          meMarker = null;
        }
        const myLocation = meRef.current;
        if (myLocation) {
          meMarker = L.marker([myLocation.lat, myLocation.lng], {
            interactive: false,
            zIndexOffset: 900,
            icon: L.divIcon({
              className: 'me-marker',
              html: '<span class="me-ring"></span><span class="me-dot"></span>',
              iconSize: [30, 30],
              iconAnchor: [15, 15],
            }),
          }).addTo(map);
        }

        const hadPoints = hadPointsRef.current;
        hadPointsRef.current = allPoints.length > 0;

        if (allPoints.length > 0 && !hadPoints) {
          const spot = findGoodSpot(allPoints);
          if (spot) {
            map.setView([spot.lat, spot.lng], 11, { animate: false });
          }
        }
      };

      const schedule = () => {
        if (debounce) window.clearTimeout(debounce);
        debounce = window.setTimeout(redraw, 130);
      };

      redrawRef.current = redraw;
      map.on('moveend zoomend resize', schedule);

      observer = new ResizeObserver(() => map?.invalidateSize());
      observer.observe(hostRef.current);

      // Land shapes load once; redraw when they arrive so water pixels disappear.
      void loadLandMask().then((mask) => {
        if (disposed || !mask) return;
        landRef.current = mask;
        redrawRef.current();
      });

      redraw();
    };

    void boot();

    return () => {
      disposed = true;
      if (debounce) window.clearTimeout(debounce);
      observer?.disconnect();
      map?.remove();
      mapRef.current = null;
      redrawRef.current = () => {};
    };
  }, []);

  useEffect(() => {
    pointsRef.current = points;
    meRef.current = myPos;
    focusKeyRef.current = focusKey;
    redrawRef.current();
  }, [points, myPos, focusKey]);

  const goToMe = async () => {
    // Always ask the device for a fresh position: the device may have moved
    // since the last test, so the old point must not be reused.
    setLocMsg('');
    setLocating(true);
    try {
      const target = await getApproxLocation({ maximumAge: 0 });
      setOwnPos(target);
      const map = mapRef.current;
      if (map) map.flyTo([target.lat, target.lng], Math.max(map.getZoom(), 12), { duration: 0.9 });
    } catch (failure) {
      setLocMsg(locationErrorMessage(failure));
    } finally {
      setLocating(false);
    }
  };

  const runSearch = async (event: FormEvent) => {
    event.preventDefault();
    const text = query.trim();
    if (text.length < 2) {
      setSearchMsg('Type at least two letters.');
      return;
    }
    setSearching(true);
    setSearchMsg('');
    setResults([]);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(`/api/search?q=${encodeURIComponent(text)}`, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      const payload = (await response.json().catch(() => null)) as
        | { places?: PlaceAnchor[]; error?: string }
        | null;
      if (!response.ok) {
        throw new Error(payload?.error ?? 'Place search is unavailable right now.');
      }
      const places = Array.isArray(payload?.places) ? payload.places : [];
      setResults(places);
      if (places.length === 0) setSearchMsg('No places found.');
    } catch (error) {
      setSearchMsg(
        error instanceof Error && error.name !== 'AbortError'
          ? error.message
          : 'Place search is unavailable right now.',
      );
    } finally {
      window.clearTimeout(timer);
      setSearching(false);
    }
  };

  const choosePlace = (place: PlaceAnchor) => {
    setSelected(place);
    setResults([]);
    setSearchMsg('');
    setQuery(place.label);
    const map = mapRef.current;
    if (map) map.flyTo([place.lat, place.lng], Math.max(map.getZoom(), 12), { duration: 0.9 });
  };

  const clearPlace = () => {
    setSelected(null);
    setQuery('');
    setResults([]);
    setSearchMsg('');
  };

  return (
    <div className="map-shell">
      <div ref={hostRef} className="map-host" />

      <div className="map-search-wrap">
        <form className="map-search" onSubmit={runSearch} role="search">
          <input
            className="map-search-input"
            type="search"
            value={query}
            placeholder="Search for a place…"
            aria-label="Search for a place"
            onChange={(event) => setQuery(event.target.value)}
          />
          <button type="submit" className="map-btn accent" disabled={searching}>
            {searching ? '…' : 'Search'}
          </button>
        </form>
        {selected && (
          <div className="search-anchor">
            <span>Near {selected.label}</span>
            <button type="button" onClick={clearPlace} aria-label="Clear place">
              ×
            </button>
          </div>
        )}
        {(results.length > 0 || searchMsg) && (
          <div className="search-results">
            {results.map((place) => (
              <button
                key={`${place.lat},${place.lng}`}
                type="button"
                className="search-result"
                onClick={() => choosePlace(place)}
              >
                {place.label}
              </button>
            ))}
            {searchMsg && <span className="search-msg">{searchMsg}</span>}
          </div>
        )}
      </div>

      <div className="map-hud">
        <div className="map-hud-top">
          {loading && (
            <span className="map-loading">
              <span className="spinner tiny" /> updating
            </span>
          )}
          <button
            type="button"
            className={`map-btn ${showPoints ? 'on' : ''}`}
            role="switch"
            aria-checked={showPoints}
            aria-label="Show point dots"
            title="Show or hide the test dots"
            onClick={togglePoints}
          >
            <span className={`map-toggle-dot ${showPoints ? 'on' : ''}`} aria-hidden="true" />
            Points {showPoints ? 'on' : 'off'}
          </button>
          <button
            type="button"
            className="map-btn"
            onClick={() => mapRef.current?.setView([22, 10], 2, { animate: true })}
          >
            World view
          </button>
          <button
            type="button"
            className="map-btn accent"
            onClick={() => void goToMe()}
            disabled={locating}
          >
            {locating ? 'Finding you…' : 'Go to your location'}
          </button>
          {locMsg && <span className="map-note">{locMsg}</span>}
        </div>

        <div className="map-legend">
          <span className="map-legend-title">Wi-Fi quality</span>
          <span
            className="map-legend-bar"
            style={{ backgroundImage: qualityGradient() }}
            aria-hidden="true"
          />
          <div className="map-legend-labels">
            <span>Poor</span>
            <span>Fair</span>
            <span>Great</span>
          </div>
          <div className="map-legend-extra">
            <span><i className="legend-swatch is-off" aria-hidden="true"></i>No connection</span>
            <span><i className="legend-swatch is-mobile" aria-hidden="true"></i>Mobile data only</span>
          </div>
          <span className="map-legend-note">
            2–10 km radius by distance moved since last test · colour = average quality · land only
          </span>
        </div>

        {points.length === 0 && (
          <div className="map-empty">
            <strong>No mapped points yet</strong>
            <span>Run a test with location sharing on to add the first point.</span>
          </div>
        )}
      </div>
    </div>
  );
}

export default memo(HeatMap);
