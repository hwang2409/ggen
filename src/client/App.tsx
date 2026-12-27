import { useEffect, useState } from 'react';
import { productName } from '../shared';

type Health = { ok: boolean; falKeyPresent: boolean };

export default function App() {
  const [health, setHealth] = useState<Health | null>(null);

  useEffect(() => {
    fetch('/api/health').then((response) => response.json()).then(setHealth).catch(() => setHealth({ ok: false, falKeyPresent: false }));
  }, []);

  return <main><h1>{productName}</h1><p>turn a small idea into a watchable vertical story.</p><p>{health ? (health.ok ? 'server ready' : 'server unavailable') : 'checking server…'}</p></main>;
}
