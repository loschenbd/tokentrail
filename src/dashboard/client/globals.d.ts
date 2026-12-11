// uPlot is loaded as its own <script> (static/uPlot.iife.min.js) before the
// bundles, so the client code sees it as a global. Its package declares the
// global (export as namespace uPlot); this pulls those types in.
/// <reference path="../../../node_modules/uplot/dist/uPlot.d.ts" />

interface Window {
  // A theme change re-renders every canvas chart on the page. Each bundle that
  // draws one chains itself onto this (dashboard.ts calls it on a toggle).
  __ttRerenderChart?: () => void;
}
