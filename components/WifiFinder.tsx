'use client';

import { useMemo, useState, type FormEvent } from 'react';
import { distanceKm, getApproxLocation, locationErrorMessage, type Coords } from '@/lib/measure';
import { timeAgo } from '@/lib/format';
import type { WifiSpot } from '@/lib/types';

type Anchor = { lat: number; lng: number; label: string } | null;

export default function WifiFinder({
  spots,
  anchor,
  me,
  coords,
  onCoords,
  picking,
  onPicking,
  onFocus,
  onAdded,
}: {
  spots: WifiSpot[];
  anchor: Anchor;
  me: Coords | null;
  coords: Coords | null;
  onCoords: (coords: Coords | null) => void;
  picking: boolean;
  onPicking: (picking: boolean) => void;
  onFocus: (spot: WifiSpot) => void;
  onAdded: (spot: WifiSpot) => void;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [place, setPlace] = useState('');
  const [filter, setFilter] = useState('');
  const [locating, setLocating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  const sorted = useMemo(() => {
    const rows = spots.map((spot) => ({
      spot,
      km: anchor ? distanceKm(anchor, spot) : null,
    }));
    if (anchor) rows.sort((a, b) => (a.km ?? 0) - (b.km ?? 0));
    else rows.sort((a, b) => b.spot.ts - a.spot.ts);
    const needle = filter.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter(({ spot }) =>
      `${spot.name} ${spot.place ?? ''}`.toLowerCase().includes(needle),
    );
  }, [spots, anchor, filter]);

  const findLocation = async () => {
    setError('');
    onPicking(false);
    setLocating(true);
    try {
      const target = await getApproxLocation({ maximumAge: 0, timeout: 15_000 });
      onCoords({ lat: Number(target.lat.toFixed(4)), lng: Number(target.lng.toFixed(4)) });
    } catch (failure) {
      if (me) {
        onCoords({ lat: Number(me.lat.toFixed(4)), lng: Number(me.lng.toFixed(4)) });
        setNote('Using your last known position. You can also pick the spot on the map.');
      } else {
        setError(`${locationErrorMessage(failure)} You can pick the spot on the map instead.`);
      }
    } finally {
      setLocating(false);
    }
  };

  const toggleForm = () => {
    setOpen((value) => !value);
    setError('');
    onPicking(false);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError('');
    setNote('');
    if (!name.trim()) {
      setError('Add a network name.');
      return;
    }
    if (!coords) {
      setError('Add a location: use your location or pick the spot on the map.');
      return;
    }
    setSubmitting(true);
    try {
      const response = await fetch('/api/wifi', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          password: password.trim() || null,
          place: place.trim() || null,
          lat: coords.lat,
          lng: coords.lng,
        }),
      });
      const payload = (await response.json().catch(() => null)) as
        | { spot?: WifiSpot; error?: string }
        | null;
      if (!response.ok || !payload?.spot) {
        throw new Error(payload?.error ?? `Could not add this spot (${response.status})`);
      }
      onAdded(payload.spot);
      setName('');
      setPassword('');
      setPlace('');
      onCoords(null);
      onPicking(false);
      setOpen(false);
      setNote(`Added ${payload.spot.name} to the free Wi-Fi map.`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not add this spot.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="wifi-panel">
      <div className="wifi-head">
        <div className="wifi-title">
          <h3>Free Wi-Fi finder</h3>
          <p className="panel-sub">
            Community-logged free hotspots · {spots.length} logged
            {anchor ? ` · nearest to ${anchor.label}` : ''}
          </p>
        </div>
        <button
          type="button"
          className="map-btn accent"
          onClick={toggleForm}
          aria-expanded={open}
        >
          {open ? 'Close form' : '+ Add free Wi-Fi'}
        </button>
      </div>

      {open && (
        <form className="wifi-form" onSubmit={submit}>
          <div className="wifi-fields">
            <label className="wifi-field">
              <span>Network name</span>
              <input
                className="wifi-input"
                value={name}
                maxLength={60}
                placeholder="e.g. CityLibraryGuest"
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label className="wifi-field">
              <span>Password (optional)</span>
              <input
                className="wifi-input"
                value={password}
                maxLength={100}
                placeholder="Leave empty if open"
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
            <label className="wifi-field">
              <span>Place name (optional)</span>
              <input
                className="wifi-input"
                value={place}
                maxLength={80}
                placeholder="e.g. Central library, Perth"
                onChange={(event) => setPlace(event.target.value)}
              />
            </label>
            <div className="wifi-field">
              <span>Location</span>
              <div className="wifi-locate">
                <button
                  type="button"
                  className="map-btn"
                  onClick={() => void findLocation()}
                  disabled={locating}
                >
                  {locating ? 'Finding you…' : coords ? 'Update location' : 'Use my location'}
                </button>
                <button
                  type="button"
                  className={`map-btn ${picking ? 'accent' : ''}`}
                  onClick={() => {
                    setError('');
                    onPicking(!picking);
                  }}
                >
                  {picking ? 'Cancel pick' : 'Pick on map'}
                </button>
                <span className="wifi-coords">
                  {picking
                    ? 'Click the map to set the spot'
                    : coords
                      ? `${coords.lat.toFixed(4)}, ${coords.lng.toFixed(4)}`
                      : 'Not set yet'}
                </span>
              </div>
            </div>
          </div>
          <p className="wifi-hint">
            Anything you add is public, including the password if you enter one. Only log
            networks that are meant to be free and shared.
          </p>
          {error && <p className="notice warn wifi-notice">{error}</p>}
          <button type="submit" className="map-btn accent" disabled={submitting}>
            {submitting ? 'Adding…' : 'Add this Wi-Fi spot'}
          </button>
        </form>
      )}

      {note && <p className="notice wifi-notice">{note}</p>}

      {spots.length === 0 ? (
        <p className="wifi-empty">
          No free Wi-Fi spots logged yet. Know a library, cafe or park with free Wi-Fi? Add it with
          the button above.
        </p>
      ) : (
        <>
          <div className="wifi-list-tools">
            <input
              className="wifi-input wifi-filter"
              type="search"
              value={filter}
              placeholder="Filter by network or place…"
              aria-label="Filter free Wi-Fi spots"
              onChange={(event) => setFilter(event.target.value)}
            />
            <span className="wifi-count">
              {sorted.length} of {spots.length}
            </span>
          </div>
          {sorted.length === 0 ? (
            <p className="wifi-empty">No spots match “{filter.trim()}”.</p>
          ) : (
            <ul className="wifi-list">
              {sorted.slice(0, 80).map(({ spot, km }) => (
                <li key={spot.id}>
                  <button type="button" className="wifi-item" onClick={() => onFocus(spot)}>
                    <span className="wifi-item-main">
                      <strong>{spot.name}</strong>
                      {spot.place && <span className="wifi-item-place">{spot.place}</span>}
                    </span>
                    <span className="wifi-item-meta">
                      {spot.password ? (
                        <span className="wifi-item-pass">Pass: {spot.password}</span>
                      ) : (
                        <span className="wifi-item-pass">No password</span>
                      )}
                      {km != null && (
                        <span>{km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`}</span>
                      )}
                      <span>{timeAgo(spot.ts)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
