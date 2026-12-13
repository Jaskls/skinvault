# SkinVault — MLBB Skin Library

A clean, fast homepage for browsing and downloading Mobile Legends: Bang Bang skins. Teal UI, glassmorphism, light/dark themes, and zero dependencies.

**Live demo:** https://jaskls.github.io/skinvault/

## Features

- Featured hero carousel with cinematic artwork, autoplay, swipe and keyboard controls
- Featured Heroes roster with role filters and a horizontal scroller
- Latest Skin Releases grid with tier filters (Legend, Epic, Collector, Starlight, Zodiac)
- Instant search across heroes and skins with match highlighting
- Favorites saved in `localStorage`, with a live counter
- Light/dark theme toggle (persisted)
- Scroll reveal, sticky header, scroll progress, toast notifications
- Fully responsive with reduced-motion and keyboard support

## Structure

```
index.html            # Single-page homepage
assets/css/style.css  # Design tokens, layout, components, responsive rules
assets/js/main.js     # Carousel, filters, search, favorites, theme
```

## Run locally

```bash
python -m http.server 4173
```

Then open `http://127.0.0.1:4173/`.

## Notes

All hero and skin names are **demo data** for the layout. Not affiliated with Moonton — fan-made demo project.
