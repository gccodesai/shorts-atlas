// Prints country outlines (Natural Earth 110m via world-atlas) as GeoJSON, for build-card-assets.py.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { feature } = require('topojson-client');
const world = require('world-atlas/countries-110m.json');
process.stdout.write(JSON.stringify(feature(world, world.objects.countries)));
