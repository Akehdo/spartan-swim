/** Резервная копия базы: backups/spartan-YYYY-MM-DD-HHMM.sql (pg_dump из контейнера Docker).
 *  Восстановление: docker exec -i spartan-swim-db psql -U spartan -d spartan < backups/файл.sql */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const dir = path.resolve(import.meta.dirname, '..', 'backups');
mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().slice(0, 16).replace('T', '-').replace(':', '');
const dump = execFileSync('docker', ['exec', 'spartan-swim-db', 'pg_dump', '-U', 'spartan', '-d', 'spartan', '--clean', '--if-exists'], { maxBuffer: 1024 ** 3 });
const file = path.join(dir, `spartan-${stamp}.sql`);
writeFileSync(file, dump);
// Храним последние 30 копий.
const old = readdirSync(dir).filter(name => /^spartan-.*\.sql$/.test(name)).sort().slice(0, -30);
old.forEach(name => rmSync(path.join(dir, name)));
console.log(`Копия сохранена: ${file}`);
