import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/globals.css';
import { AppErrorBoundary } from './components/AppErrorBoundary';
import { AppProviders } from './app/providers';
import { AppRouter } from './app/router';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <AppProviders>
        <AppRouter />
      </AppProviders>
    </AppErrorBoundary>
  </React.StrictMode>,
);
