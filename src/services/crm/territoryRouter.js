const { spawn } = require('node:child_process');
const { existsSync, chmodSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..', 'routing');
const EXECUTABLE = path.join(ROOT, 'valhalla/bin/valhalla_service');
const CONFIG = path.join(ROOT, 'config.json');
const graph = path.join(ROOT, 'tiles.tar');
const RELEASE = path.join(ROOT,'release.json');
let processHandle;
let routesReady = false;

function embeddedRouteUrl() {
  return processHandle && !processHandle.killed ? 'http://127.0.0.1:19912/' : null;
}

function embeddedGraphVersion() {
  return embeddedRouteUrl() ? require(RELEASE).graphVersion : null;
}

function territoryRouterState() {
  if (process.env.VALHALLA_URL) return 'external';
  if (!embeddedRouteUrl()) return 'unavailable';
  return routesReady ? 'ready' : 'starting';
}

async function verifyEmbeddedRoutes(child) {
  const probe = [{lat:16.86008,lon:77.61548},{lat:16.8654,lon:77.61575}];
  for (let attempt=0; attempt<16 && processHandle===child; attempt+=1) {
    try {
      const response = await fetch(new URL('route',embeddedRouteUrl()),{
        method:'POST',signal:AbortSignal.timeout(1500),headers:{'Content-Type':'application/json'},
        body:JSON.stringify({locations:probe,costing:'auto',units:'kilometers',directions_type:'none'}),
      });
      if (response.ok && Number((await response.json()).trip?.summary?.length)>0) {
        routesReady=true;
        return;
      }
    } catch { /* Wait for the local tile index to initialize. */ }
    await new Promise((resolve)=>setTimeout(resolve,500).unref());
  }
}

function startTerritoryRouter() {
  if (process.env.VALHALLA_URL || processHandle || ![EXECUTABLE, CONFIG, graph, RELEASE].every((file) => existsSync(file))) return;
  try { chmodSync(EXECUTABLE,0o755); }
  catch (error) { console.error('[territory router] Could not make the embedded binary executable:',error.code); return; }
  const child = spawn(EXECUTABLE,[CONFIG,'2'],{
    cwd:ROOT, stdio:['ignore','ignore','inherit'],
    env:{ LANG:'C.UTF-8', LD_LIBRARY_PATH:path.join(ROOT,'pyvalhalla.libs') },
  });
  processHandle = child;
  void verifyEmbeddedRoutes(child);
  child.once('error',(error)=>{
    console.error('[territory router] Failed to launch:',error.code);
    processHandle=null;
    routesReady=false;
  });
  child.once('exit',(code,signal)=>{
    console.warn('[territory router] Exited:',code,signal);
    processHandle=null;
    routesReady=false;
  });
}

function stopTerritoryRouter() {
  processHandle?.kill('SIGTERM');
}

module.exports={startTerritoryRouter,stopTerritoryRouter,embeddedRouteUrl,embeddedGraphVersion,territoryRouterState};
