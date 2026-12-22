'use client';

import { memo, useEffect, useRef, useState } from 'react';
import 'leaflet/dist/leaflet.css';
import type { ImageOverlay, LayerGroup, Map as LeafletMap, Marker } from 'leaflet';
import { gradeOf, qualityColor, qualityGradient, qualityRgb } from '@/lib/quality';
import { timeAgo } from '@/lib/format';
import type { SnapshotPoint } from '@/lib/types';
import { getApproxLocation, locationErrorMessage, type Coords } from '@/lib/measure';

type Bounds = { west: number; east: number; north: number; south: number };

const MAX_LAT = 85.05112878;
const TRANSPARENT =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function mercatorY(lat: number): number {
  const clamped = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
  const radians = (clamped * Math.PI) / 180;
  return Math.log(Math.tan(Math.PI / 4 + radians / 2));
}

/**
 * Paints an average-quality field into a small grid and lets the browser
 * smooth it while stretching the image over the current map bounds.
 */
function buildHeatUrl(points: SnapshotPoint[], bounds: Bounds, aspect: number): string {
  const width = 144;
  const height = Math.max(48, Math.min(180, Math.round(width / Math.max(0.6, aspect))));

  const northY = mercatorY(bounds.north);
  const southY = mercatorY(bounds.south);
  const spanY = northY - southY;
  const spanX = bounds.east - bounds.west;
  if (spanX <= 0 || spanY <= 0) return TRANSPARENT;

  const weights = new Float32Array(width * height);
  const qualities = new Float32Array(width * height);

  const KM_PER_DEG_LAT = 110.574;
  const KM_PER_DEG_LNG = 111.32;
  const DEG_TO_RAD = Math.PI / 180;
  const REACH = 2.1;
  const REACH_SQ = REACH * REACH;
  // Influence below this value is outside the circular reach.
  const CUT = Math.exp(-REACH_SQ / 2.4);
  const expX = new Float32Array(width);
  const expY = new Float32Array(height);

  for (const point of points) {
    let lng = point.lng;
    while (lng < bounds.west) lng += 360;
    while (lng > bounds.east) lng -= 360;

    const x = ((lng - bounds.west) / spanX) * width;
    const y = ((northY - mercatorY(point.lat)) / spanY) * height;

    // Each test covers a circle of 3 km diameter (1.5 km radius) on the ground.
    const cosLat = Math.max(0.05, Math.cos(point.lat * DEG_TO_RAD));
    const kmPerPxX = (spanX / width) * KM_PER_DEG_LNG * cosLat;
    const kmPerPxY = (spanY / height) * cosLat * (180 / Math.PI) * KM_PER_DEG_LAT;
    const rx = Math.max(0.35, 1.5 / kmPerPxX);
    const ry = Math.max(0.35, 1.5 / kmPerPxY);
    const boxX = Math.ceil(rx * REACH);
    const boxY = Math.ceil(ry * REACH);

    if (x + boxX < 0 || x - boxX > width - 1 || y + boxY < 0 || y - boxY > height - 1) continue;

    const weight = 1 + Math.min(2.4, Math.log2(1 + point.n) * 0.7);
    const weightedQuality = weight * point.q;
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

    for (let py = y0; py <= y1; py++) {
      const fy = expY[py];
      if (fy <= CUT) continue;
      const row = py * width;
      for (let px = x0; px <= x1; px++) {
        const influence = expX[px] * fy;
        if (influence <= CUT) continue;
        const index = row + px;
        weights[index] += influence * weight;
        qualities[index] += influence * weightedQuality;
      }
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return TRANSPARENT;

  const image = context.createImageData(width, height);
  const data = image.data;

  for (let index = 0; index < width * height; index++) {
    const weight = weights[index];
    if (weight < 0.035) continue;
    const quality = qualities[index] / weight;
    const [red, green, blue] = qualityRgb(quality);
    const alpha = Math.min(0.9, 1 - Math.exp(-0.5 * weight)) * 255;
    const offset = index * 4;
    data[offset] = red;
    data[offset + 1] = green;
    data[offset + 2] = blue;
    data[offset + 3] = Math.round(alpha);
  }

  context.putImageData(image, 0, 0);
  return canvas.toDataURL('image/png');
}

function popupHtml(point: SnapshotPoint): string {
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
  const redrawRef = useRef<() => void>(() => {});
  const pointsRef = useRef(points);
  const meRef = useRef<Coords | null>(me);
  const focusRef = useRef<number | null>(null);
  const focusKeyRef = useRef<number | null>(focusKey);
  const hadPointsRef = useRef(false);
  const [ownPos, setOwnPos] = useState<Coords | null>(null);
  const [locating, setLocating] = useState(false);
  const [locMsg, setLocMsg] = useState('');
  const myPos = me ?? ownPos;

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

      // Plain OpenStreetMap tiles: no account, no API key.
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution:
          '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      }).addTo(map);

      L.control.zoom({ position: 'bottomright', zoomInTitle: 'Zoom in', zoomOutTitle: 'Zoom out' }).addTo(map);
      L.control.attribution({ position: 'bottomright', prefix: false }).addTo(map);

      const overlay: ImageOverlay = L.imageOverlay(TRANSPARENT, map.getBounds(), {
        opacity: 0.82,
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

        overlay.setBounds(padded);
        overlay.setUrl(
          allPoints.length > 0
            ? buildHeatUrl(allPoints, bounds, size.x / Math.max(1, size.y))
            : TRANSPARENT,
        );

        markerLayer.clearLayers();
        if (map.getZoom() >= 4 && allPoints.length > 0) {
          for (const point of allPoints.slice(0, 700)) {
            if (!padded.contains([point.lat, point.lng])) continue;
            const color = qualityColor(point.q);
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

        if (
          allPoints.length > 0 &&
          (!hadPoints || focusRef.current !== focusKeyRef.current)
        ) {
          focusRef.current = focusKeyRef.current;
          const latLngs = allPoints.map((point) => [point.lat, point.lng] as [number, number]);
          map.fitBounds(L.latLngBounds(latLngs), {
            padding: [44, 44],
            maxZoom: 5.5,
            animate: false,
          });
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
    let target = myPos;
    if (!target) {
      setLocMsg('');
      setLocating(true);
      try {
        target = await getApproxLocation();
        setOwnPos(target);
      } catch (failure) {
        setLocMsg(locationErrorMessage(failure));
        return;
      } finally {
        setLocating(false);
      }
    }
    const map = mapRef.current;
    if (map) map.flyTo([target.lat, target.lng], Math.max(map.getZoom(), 12), { duration: 0.9 });
  };

  return (
    <div className="map-shell">
      <div ref={hostRef} className="map-host" />

      <div className="map-hud">
        <div className="map-hud-top">
          {loading && (
            <span className="map-loading">
              <span className="spinner tiny" /> updating
            </span>
          )}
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
          <span className="map-legend-note">3 km diameter per test · stronger colour = more tests</span>
        </div>

        {points.length === 0 && (
          <div className="map-empty">
            <strong>No points in this window yet</strong>
            <span>Run a test with location sharing on to add the first point.</span>
          </div>
        )}
      </div>
    </div>
  );
}

export default memo(HeatMap);
