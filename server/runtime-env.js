import { existsSync } from 'node:fs';
// Local .env is never copied into the browser bundle. Docker receives the value
// through Compose's explicit environment entry instead.
if(existsSync('.env'))process.loadEnvFile('.env');
