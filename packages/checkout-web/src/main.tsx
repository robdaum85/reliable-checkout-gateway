import React from 'react';
import { createRoot } from 'react-dom/client';
import { Checkout } from './Checkout';
import './styles.css';

// O id da sessão vem do caminho, não de query string: a URL é gerada pela
// API e atravessa o proxy sem reescrita.
const sessionId = window.location.pathname.split('/checkout/')[1] ?? '';

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Checkout sessionId={sessionId} />
  </React.StrictMode>,
);
