/**
 * Intégration : exécution d'essai (rollback) — les écritures sont annulées à la
 * fin, la trace et les snapshots restent.
 * Lancer :   npx tsx --tsconfig tsconfig.node.json scripts/integration-trial.ts
 */
import { join } from 'node:path'
import { SidecarService } from '../src/main/services/SidecarService'
import { DebugService } from '../src/main/services/DebugService'
import { closeAllPools, getPool } from '../src/main/services/SqlService'
import type { ConnectionConfig } from '../src/shared/types'

const CONNECTION: ConnectionConfig = {
  server: 'localhost',
  port: 14333,
  database: 'master',
  user: 'sa',
  password: 'GTrace!Dev2026',
  trustServerCertificate: true
}

let failures = 0
function check(label: string, ok: boolean, detail?: unknown): void {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok ? '' : ` — ${JSON.stringify(detail)}`}`)
  if (!ok) failures++
}

async function count(): Promise<number> {
  const pool = await getPool(CONNECTION)
  const r = await pool.request().query<{ n: number }>('SELECT COUNT(*) AS n FROM dbo.GTraceTrial')
  return r.recordset[0].n
}

async function main(): Promise<void> {
  const sidecar = new SidecarService(join(__dirname, '..', 'resources', 'sidecar', 'GTrace.Parser.exe'))
  const debug = new DebugService(sidecar)
  const pool = await getPool(CONNECTION)
  await pool.request().batch(
    `IF OBJECT_ID('dbo.GTraceTrial') IS NOT NULL DROP TABLE dbo.GTraceTrial;
     CREATE TABLE dbo.GTraceTrial (Id int, Val int);`
  )

  try {
    // 1. Essai simple : insertions et mise à jour, visibles pendant l'exécution.
    const r1 = await debug.run({
      connection: CONNECTION,
      sql: `DECLARE @n int;
INSERT INTO dbo.GTraceTrial VALUES (1, 10), (2, 20);
UPDATE dbo.GTraceTrial SET Val = Val + 1;
SELECT @n = COUNT(*) FROM dbo.GTraceTrial;
SELECT Id, Val FROM dbo.GTraceTrial ORDER BY Id;`,
      snapshots: ['dbo.GTraceTrial'],
      rollback: true
    })
    check('essai : aucune erreur', r1.errors.length === 0, r1.errors)
    check('essai : les lignes sont visibles pendant l’exécution', r1.resultsets[0]?.rows.length === 2, r1.resultsets)
    check('essai : @n vaut 2 dans la trace', r1.steps.some((s) => s.variables['@n'] === 2))
    check('essai : snapshots de la table capturés', r1.snapshots.length >= 2, r1.snapshots.length)
    check('essai : annulation complète annoncée', r1.rollback === 'complete', r1.rollback)
    check('essai : la table est vide après', (await count()) === 0)

    // 2. La procédure ouvre et valide sa propre transaction : imbriquée dans
    //    celle de l'essai, son COMMIT ne valide rien.
    const r2 = await debug.run({
      connection: CONNECTION,
      sql: `BEGIN TRANSACTION;
INSERT INTO dbo.GTraceTrial VALUES (3, 30);
COMMIT;`,
      rollback: true
    })
    check('COMMIT interne : annulation complète', r2.rollback === 'complete', r2.rollback)
    check('COMMIT interne : la table est vide après', (await count()) === 0)

    // 3. La procédure annule elle-même la transaction puis écrit encore :
    //    cette écriture-là échappe à l'essai, et on le dit.
    const r3 = await debug.run({
      connection: CONNECTION,
      sql: `BEGIN TRANSACTION;
INSERT INTO dbo.GTraceTrial VALUES (4, 40);
ROLLBACK;
INSERT INTO dbo.GTraceTrial VALUES (5, 50);`,
      rollback: true
    })
    check('ROLLBACK interne : annulation partielle signalée', r3.rollback === 'partial', r3.rollback)
    check('ROLLBACK interne : pas d’erreur 266 parasite', !r3.errors.some((e) => e.number === 266), r3.errors)
    check('ROLLBACK interne : l’écriture d’après est restée (limite connue)', (await count()) === 1)
    await pool.request().batch('DELETE FROM dbo.GTraceTrial')

    // 4. Exécution normale : rien n'est annulé, rien n'est annoncé.
    const r4 = await debug.run({ connection: CONNECTION, sql: 'INSERT INTO dbo.GTraceTrial VALUES (6, 60);' })
    check('exécution normale : pas de champ rollback', r4.rollback === undefined, r4.rollback)
    check('exécution normale : l’écriture reste', (await count()) === 1)
  } finally {
    await pool.request().batch(`IF OBJECT_ID('dbo.GTraceTrial') IS NOT NULL DROP TABLE dbo.GTraceTrial;`)
    sidecar.dispose()
    await closeAllPools()
  }

  console.log(failures === 0 ? '\nExécution d’essai : OK' : `\n${failures} échec(s)`)
  process.exit(failures === 0 ? 0 : 1)
}

void main()
