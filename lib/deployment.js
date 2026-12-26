'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');

function generateManifest(server, options = {}) {
  const addr = server.server?.address();
  const port = (addr && addr.port) || server.port || 9119;
  const host = server.host || '127.0.0.1';
  const endpoint = `http://${host}:${port}`;
  
  return {
    schema: 'purpclaw.deployment-manifest.v1',
    name: options.name || 'purpclaw-agent-deployment',
    version: '0.9.0-rc',
    endpoint,
    capabilities: server.gateway.capabilities(),
    security: {
      type: server.token ? 'bearer' : 'none',
      token_configured: !!server.token
    },
    target: options.target || 'local-pm2',
    timestamp: new Date().toISOString()
  };
}

function generateEcosystemConfig(manifest, options = {}) {
  const env = {
    PURPCLAW_GATEWAY_TOKEN: manifest.security.token_configured ? 'configured-token' : '',
    PORT: String(new URL(manifest.endpoint).port || 9119)
  };

  return {
    apps: [{
      name: manifest.name,
      script: './lib/agent-gateway-server.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        ...env,
        ...options.env
      }
    }]
  };
}

function verify(endpoint, token = '', pathName = '/health') {
  return new Promise((resolve, reject) => {
    const url = new URL(pathName, endpoint);
    const headers = token ? { 'Authorization': `Bearer ${token}` } : {};

    const req = http.request(url, { method: 'GET', headers }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode !== 200) {
          return reject(new Error(`Deployment verification failed with status: ${res.statusCode}`));
        }
        try {
          const body = JSON.parse(data);
          resolve({ ok: true, body });
        } catch (e) {
          resolve({ ok: true, raw: data });
        }
      });
    });

    req.on('error', reject);
    req.setTimeout(5000, () => {
      req.destroy();
      reject(new Error('Deployment verification timed out'));
    });
    req.end();
  });
}

module.exports = {
  generateManifest,
  generateEcosystemConfig,
  verify
};
