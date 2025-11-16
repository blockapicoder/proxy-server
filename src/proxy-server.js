#!/usr/bin/env node
// proxy.js
// Usage : node proxy.js [repertoire]
// - par défaut : repertoire = process.cwd()
// - lit proxy.json dans ce répertoire
// - crée un proxy par entrée
// - log chaque requête/réponse :
//   * <uuid>.q : body de la requête (si présent)
//   * <uuid>.r : body de la réponse (si présent)
//   * flux.json : un tableau JSON contenant tous les flux

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

// ---------- Config de base ----------

const baseDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : process.cwd();

const proxyConfigPath = path.join(baseDir, 'proxy.json');
const fluxFilePath = path.join(baseDir, 'flux.json');

if (!fs.existsSync(proxyConfigPath)) {
  console.error(`proxy.json introuvable dans : ${proxyConfigPath}`);
  process.exit(1);
}

// Lecture du fichier proxy.json
let proxies;
try {
  const raw = fs.readFileSync(proxyConfigPath, 'utf8');
  proxies = JSON.parse(raw);
} catch (err) {
  console.error('Erreur de lecture/parsing de proxy.json :', err);
  process.exit(1);
}

if (!Array.isArray(proxies)) {
  console.error('proxy.json doit contenir un tableau de proxies.');
  process.exit(1);
}

// ---------- Gestion de flux.json comme tableau ----------

let flux = [];

if (fs.existsSync(fluxFilePath)) {
  try {
    const rawFlux = fs.readFileSync(fluxFilePath, 'utf8').trim();
    if (rawFlux) {
      const parsed = JSON.parse(rawFlux);
      if (Array.isArray(parsed)) {
        flux = parsed;
      } else {
        console.warn('flux.json existant mais non-tableau, on réinitialise à [].');
      }
    }
  } catch (err) {
    console.warn('Impossible de parser flux.json, on réinitialise à [].', err);
  }
}

// s’assure qu’il existe au moins un fichier JSON valide
if (!fs.existsSync(fluxFilePath)) {
  try {
    fs.writeFileSync(fluxFilePath, '[]', 'utf8');
  } catch (err) {
    console.error('Erreur lors de la création de flux.json :', err);
  }
}

/**
 * Sauvegarde le tableau flux complet dans flux.json.
 */
function saveFlux() {
  const content = JSON.stringify(flux, null, 2);
  fs.writeFile(fluxFilePath, content, (err) => {
    if (err) {
      console.error('Erreur d’écriture dans flux.json :', err);
    }
  });
}

/**
 * Ajoute une entrée dans le tableau flux et persiste flux.json.
 */
function appendFlux(entry) {
  flux.push(entry);
  saveFlux();
}

/**
 * Écrit un buffer dans un fichier (dans baseDir).
 */
function writeBodyFile(fileName, buffer) {
  const fullPath = path.join(baseDir, fileName);
  fs.writeFile(fullPath, buffer, (err) => {
    if (err) {
      console.error(`Erreur d’écriture du fichier ${fileName} :`, err);
    }
  });
}

// ---------- Création des proxies ----------

function createProxyServer(cfg) {
  const { name, port, target } = cfg;

  let targetUrl;
  try {
    targetUrl = new URL(target);
  } catch (err) {
    console.error(`Config invalide pour "${name}" : target="${target}"`, err);
    return;
  }

  const isHttps = targetUrl.protocol === 'https:';
  const client = isHttps ? https : http;

  const server = http.createServer((req, res) => {
    const id = randomUUID();
    const startedAt = new Date().toISOString();

    const reqChunks = [];
    req.on('data', (chunk) => {
      reqChunks.push(chunk);
    });

    req.on('error', (err) => {
      console.error('Erreur lecture requête client :', err);
      res.statusCode = 500;
      res.end('Erreur lecture requête');
    });

    req.on('end', () => {
      const reqBody = Buffer.concat(reqChunks);
      const reqBodyFile = reqBody.length ? `${id}.q` : null;

      if (reqBodyFile) {
        writeBodyFile(reqBodyFile, reqBody);
      }

      const headers = {
        ...req.headers,
        host: targetUrl.host,
      };

      const options = {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port || (isHttps ? 443 : 80),
        method: req.method,
        path: req.url,
        headers,
      };

      const proxyReq = client.request(options, (proxyRes) => {
        const resChunks = [];

        res.writeHead(proxyRes.statusCode || 500, proxyRes.headers);

        proxyRes.on('data', (chunk) => {
          resChunks.push(chunk);
          res.write(chunk);
        });

        proxyRes.on('end', () => {
          res.end();

          const resBody = Buffer.concat(resChunks);
          const resBodyFile = resBody.length ? `${id}.r` : null;

          if (resBodyFile) {
            writeBodyFile(resBodyFile, resBody);
          }

          const fluxEntry = {
            id,
            timestamp: startedAt,
            proxy: {
              name,
              port,
              target,
            },
            request: {
              method: req.method,
              url: req.url,
              headers: req.headers,
              bodyFile: reqBodyFile,
            },
            response: {
              statusCode: proxyRes.statusCode,
              headers: proxyRes.headers,
              bodyFile: resBodyFile,
            },
          };

          appendFlux(fluxEntry);
        });

        proxyRes.on('error', (err) => {
          console.error('Erreur sur la réponse de la cible :', err);
          res.statusCode = 502;
          res.end('Bad gateway (réponse cible)');
        });
      });

      proxyReq.on('error', (err) => {
        console.error('Erreur lors du forward vers la cible :', err);
        res.statusCode = 502;
        res.end('Bad gateway (forward)');
      });

      if (reqBody.length) {
        proxyReq.write(reqBody);
      }
      proxyReq.end();
    });
  });

  server.listen(port, () => {
    console.log(
      `Proxy "${name}" prêt : http://localhost:${port} -> ${target}`
    );
  });

  server.on('error', (err) => {
    console.error(`Erreur sur le serveur proxy "${name}" (port ${port}) :`, err);
  });
}

// ---------- Validation & lancement ----------

for (const cfg of proxies) {
  if (
    !cfg ||
    typeof cfg.name !== 'string' ||
    typeof cfg.port !== 'number' ||
    typeof cfg.target !== 'string'
  ) {
    console.error('Entrée invalide dans proxy.json :', cfg);
    continue;
  }
  createProxyServer(cfg);
}
