'use client';

import { memo, useEffect, useRef, useState, type FormEvent } from 'react';
import 'leaflet/dist/leaflet.css';
import type { ImageOverlay, LayerGroup, Map as LeafletMap, Marker } from 'leaflet';
import { gradeOf, qualityColor, qualityGradient, qualityRgb } from '@/lib/quality';
import { timeAgo } from '@/lib/format';
import { loadLandMask, type LandMask, type LandTester } from '@/lib/land';
import type { SnapshotPoint, WifiSpot } from '@/lib/types';
import { getApproxLocation, locationErrorMessage, type Coords } from '@/lib/measure';

type Bounds = { west: number; east: number; north: number; south: number };
type PlaceAnchor = { lat: number; lng: number; label: string };
type FocusRequest = { lat: number; lng: number; id: number } | null;

const MAX_LAT = 85.05112878;
// A fully transparent 1x1 PNG (alpha 0).
const TRANSPARENT =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function mercatorY(lat: number): number {
  const clamped = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
  const radians = (clamped * Math.PI) / 180;
  return Math.log(Math.tan(Math.PI / 4 + radians / 2));
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Paints an average-quality field into a small grid and lets the browser
 * smooth it while stretching the image over the current map bounds.
 * Pixels over water are left empty so the heat stays on land.
 */
function buildHeatUrl(
  points: SnapshotPoint[],
  bounds: Bounds,
  aspect: number,
  isLand: LandTester | null,
): string {
  const width = 144;
  const height = Math.max(48, Math.min(180, Math.round(width / Math.max(0.6, aspect))));

  const northY = mercatorY(bounds.north);
  const southY = mercatorY(bounds.south);
  const spanY = northY - southY;
  const spanX = bounds.east - bounds.west;
  if (spanX <= 0 || spanY <= 0) return TRANSPARENT;

  const weights = new Float32Array(width * height);
  const reds = new Float32Array(width * height);
  const greens = new Float32Array(width * height);
  const blues = new Float32Array(width * height);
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

  for (const point of points) {
    let lng = point.lng;
    while (lng < bounds.west) lng += 360;
    while (lng > bounds.east) lng -= 360;

    const x = ((lng - bounds.west) / spanX) * width;
    const y = ((northY - mercatorY(point.lat)) / spanY) * height;

    // Wi-Fi tests use the quality ramp; no-signal marks and mobile-only checks are grey.
    const kind = point.k ?? 'test';
    const [pointRed, pointGreen, pointBlue] =
      kind === 'test'
        ? qualityRgb(point.q)
        : kind === 'nosignal'
          ? [42, 46, 54]
          : [126, 132, 141];

    // Radius follows how far the device moved since the last test (2–10 km).
    const radiusKm = Math.min(10, Math.max(2, Number.isFinite(point.r) ? point.r : 2)) * SPREAD;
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

    for (let py = y0; py <= y1; py++) {
      const fy = expY[py];
      if (fy <= CUT) continue;
      const row = py * width;
      for (let px = x0; px <= x1; px++) {
        const influence = expX[px] * fy;
        if (influence <= CUT) continue;
        const index = row + px;
        weights[index] += influence;
        reds[index] += influence * pointRed;
        greens[index] += influence * pointGreen;
        blues[index] += influence * pointBlue;
        if (influence > peaks[index]) peaks[index] = influence;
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

  const rowLat = new Float32Array(height);
  for (let py = 0; py < height; py++) {
    const y = northY - ((py + 0.5) / height) * spanY;
    rowLat[py] = Math.atan(Math.sinh(y)) / DEG_TO_RAD;
  }

  for (let py = 0; py < height; py++) {
    const lat = rowLat[py];
    const row = py * width;
    for (let px = 0; px < width; px++) {
      const index = row + px;
      const weight = weights[index];
      if (weight < 0.035) continue;
      if (isLand && !isLand(lat, bounds.west + ((px + 0.5) / width) * spanX)) continue;
      const red = Math.round(reds[index] / weight);
      const green = Math.round(greens[index] / weight);
      const blue = Math.round(blues[index] / weight);
      // Opacity comes from the nearest location only, not from the test count.
      const alpha = Math.min(0.9, 1 - Math.exp(-1.15 * peaks[index])) * 255;
      const offset = index * 4;
      data[offset] = Math.max(0, Math.min(255, red));
      data[offset + 1] = Math.max(0, Math.min(255, green));
      data[offset + 2] = Math.max(0, Math.min(255, blue));
      data[offset + 3] = Math.round(alpha);
    }
  }

  context.putImageData(image, 0, 0);
  return canvas.toDataURL('image/png');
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

function wifiPopupHtml(spot: WifiSpot): string {
  const place = spot.place ? `<div class="wifi-pop-place">${escapeHtml(spot.place)}</div>` : '';
  const note = spot.note ? `<div class="wifi-pop-note">${escapeHtml(spot.note)}</div>` : '';
  const password = spot.password
    ? `<div class="wifi-pop-pass">Password: <code>${escapeHtml(spot.password)}</code></div>`
    : '<div class="wifi-pop-pass">No password listed</div>';
  const by = spot.by ? ` · by ${escapeHtml(spot.by)}` : '';
  return `<div class="wifi-pop">
    <div class="wifi-pop-top"><span class="wifi-pop-dot"></span><strong>${escapeHtml(spot.name)}</strong></div>
    ${place}
    ${note}
    ${password}
    <div class="map-pop-time">${spot.pending ? 'Waiting to upload' : `Added ${timeAgo(spot.ts)}`}${by}</div>
  </div>`;
}

function HeatMap({
  points,
  me,
  loading = false,
  focusKey,
  wifiSpots = [],
  focusRequest = null,
  onPlaceSelect,
  onMapClick,
  picking = false,
}: {
  points: SnapshotPoint[];
  me: Coords | null;
  loading?: boolean;
  focusKey: number | null;
  wifiSpots?: WifiSpot[];
  focusRequest?: FocusRequest;
  onPlaceSelect?: (anchor: PlaceAnchor | null) => void;
  onMapClick?: (coords: Coords) => void;
  picking?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<LeafletMap | null>(null);
  const leafletRef = useRef<typeof import('leaflet') | null>(null);
  const searchMarkerRef = useRef<Marker | null>(null);
  const clickRef = useRef(onMapClick);
  const redrawRef = useRef<() => void>(() => {});
  const pointsRef = useRef(points);
  const meRef = useRef<Coords | null>(me);
  const focusRef = useRef<number | null>(null);
  const focusKeyRef = useRef<number | null>(focusKey);
  const wifiRef = useRef(wifiSpots);
  const hadPointsRef = useRef(false);
  const landRef = useRef<LandMask | null>(null);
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

  useEffect(() => {
    clickRef.current = onMapClick;
  }, [onMapClick]);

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

      map.on('click', (event) => {
        clickRef.current?.({ lat: event.latlng.lat, lng: event.latlng.lng });
      });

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
      const wifiLayer: LayerGroup = L.layerGroup().addTo(map);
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
        const tester = mask ? mask.within(bounds) : null;

        overlay.setBounds(padded);
        overlay.setUrl(
          allPoints.length > 0
            ? buildHeatUrl(allPoints, bounds, size.x / Math.max(1, size.y), tester)
            : TRANSPARENT,
        );

        markerLayer.clearLayers();
        // Dots only show when zoomed in; far out the heat alone is shown.
        if (map.getZoom() >= 6 && allPoints.length > 0) {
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

        wifiLayer.clearLayers();
        for (const spot of wifiRef.current) {
          if (!padded.contains([spot.lat, spot.lng])) continue;
          L.marker([spot.lat, spot.lng], {
            zIndexOffset: 500,
            icon: L.divIcon({
              className: 'wifi-marker',
              html: '<span class="wifi-pin"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="12.2" r="1.7" fill="currentColor"/><path d="M5 9.2a4.4 4.4 0 0 1 6 0" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M2.6 6.6a7.8 7.8 0 0 1 10.8 0" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" opacity=".55"/></svg></span>',
              iconSize: [24, 24],
              iconAnchor: [12, 12],
            }),
          })
            .bindPopup(wifiPopupHtml(spot), { closeButton: false, maxWidth: 240 })
            .addTo(wifiLayer);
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

  useEffect(() => {
    wifiRef.current = wifiSpots;
    redrawRef.current();
  }, [wifiSpots]);

  useEffect(() => {
    if (!focusRequest) return;
    const map = mapRef.current;
    if (!map) return;
    map.flyTo([focusRequest.lat, focusRequest.lng], Math.max(map.getZoom(), 14), { duration: 0.8 });
  }, [focusRequest]);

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
    onPlaceSelect?.(place);
  };

  const clearPlace = () => {
    setSelected(null);
    setQuery('');
    setResults([]);
    setSearchMsg('');
    onPlaceSelect?.(null);
  };

  return (
    <div className={`map-shell ${picking ? 'is-picking' : ''}`}>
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
            <span>Wi-Fi near {selected.label}</span>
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
