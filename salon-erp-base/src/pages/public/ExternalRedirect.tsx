import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';

export default function ExternalRedirect() {
  const { pathname } = useLocation();

  useEffect(() => {
    window.location.replace(`https://hivance.app${pathname}`);
  }, [pathname]);

  return null;
}
