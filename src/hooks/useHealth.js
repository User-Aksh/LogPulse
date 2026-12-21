import { useEffect, useState } from 'react';

export function useHealth(isVisible) {
  const [health, setHealth] = useState(null);
  const [healthy, setHealthy] = useState(null);

  useEffect(() => {
    if (!isVisible) return undefined;
    let active = true;

    const checkHealth = async () => {
      try {
        const response = await fetch('/health', { credentials: 'same-origin' });
        const body = await response.json().catch(() => null);
        if (!active) return;
        setHealthy(response.ok);
        setHealth(body);
      } catch {
        if (!active) return;
        setHealthy(false);
        setHealth(null);
      }
    };

    checkHealth();
    const timer = setInterval(checkHealth, 15000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [isVisible]);

  return { healthy, health };
}
