import fs from 'node:fs';
import pg, { type Client } from 'pg';
import { TABLE_SPECS, type TableName, type PgType } from '../tables.ts';

export type Column = string | number;

// 행을 어디로 내보낼지(TSV 파일 또는 Neon DB)만 다룬다. 파싱이나 GitHub는 모른다.

/**
 * 행 배열을 TSV로 저장한다. 원격 DB의 IDENTITY 열처럼, 입력과 별개로 맨 앞에 1부터 시작하는 연번 id 열을 붙인다.
 * id는 파일마다(테이블마다) 새로 매긴다.
 */
function writeTSV<K extends string>(rows: readonly Record<K, Column>[], keys: readonly K[], filePath: string): void {
  const header = ['id', ...keys].join('\t');
  const lines = rows.map((row, i) => [i + 1, ...keys.map((key) => row[key])].join('\t'));
  const tsvContent = [header, ...lines].join('\n');
  fs.writeFileSync(filePath, tsvContent, 'utf-8');
}

// ---------------------------------------------------------------------------
// Neon(Postgres) 적재
// ---------------------------------------------------------------------------

/**
 * 실제 DB의 texts 테이블 구조가 TABLE_SPECS와 같은지 확인한다. 다르면 오류로 멈춘다.
 * schema.sql은 CREATE TABLE IF NOT EXISTS라서 이미 있는 테이블은 고쳐 주지 않는다.
 * 그래서 DB가 예전 정의 그대로 남아 있으면 적재 도중에 엉뚱한 오류(예: id NOT NULL 위반)로 드러난다.
 * 이를 적재 전에 알아보기 쉬운 메시지로 알려 준다.
 */
async function verifySchema(db: Client): Promise<void> {
  const { rows } = await db.query<{
    table_name: string; column_name: string; data_type: string; is_identity: string;
  }>(
    `SELECT table_name, column_name, data_type, is_identity
       FROM information_schema.columns
      WHERE table_schema = 'texts'`,
  );
  const problems: string[] = [];
  for (const [tableName, spec] of Object.entries(TABLE_SPECS)) {
    const actual = new Map(rows.filter((r) => r.table_name === tableName).map((r) => [r.column_name, r]));
    if (actual.size === 0) {
      problems.push(`texts.${tableName} 테이블이 없습니다.`);
      continue;
    }
    if (actual.get('id')?.is_identity !== 'YES') {
      problems.push(`texts.${tableName}.id가 GENERATED ALWAYS AS IDENTITY가 아닙니다.`);
    }
    const expected = new Map(Object.entries(spec).map(([key, type]) => [key.toLowerCase(), type]));
    for (const [column, type] of expected) {
      const found = actual.get(column);
      if (!found) problems.push(`texts.${tableName}.${column} 열이 DB에 없습니다.`);
      else if (found.data_type !== type) problems.push(`texts.${tableName}.${column}의 타입이 ${found.data_type}입니다(기대: ${type}).`);
    }
    for (const column of actual.keys()) {
      if (column !== 'id' && !expected.has(column)) {
        problems.push(`texts.${tableName}.${column} 열이 TABLE_SPECS(src/db/tables.ts)에 없습니다.`);
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`DB 스키마가 src/db/tables.ts와 다릅니다. schema.sql을 반영했는지 확인하세요.\n- ${problems.join('\n- ')}`);
  }
}

async function connectNeon(): Promise<Client> {
  const url = process.env.STORAGE_DATABASE_URL_UNPOOLED || process.env.STORAGE_DATABASE_URL;
  if (!url) {
    throw new Error('STORAGE_DATABASE_URL_UNPOOLED (또는 STORAGE_DATABASE_URL) 환경변수가 설정되어 있지 않습니다.');
  }
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  return db;
}

/**
 * writeTSV의 대체. 행 객체의 배열을 받아 tableName 테이블에 적재한다.
 * 기존 행은 지우지 않고 INSERT만 한다. 중복을 피하려면 호출하는 쪽(main)이 먼저 DELETE해야 한다.
 * 여러 책의 행이 섞여 있어도 된다.
 * 트랜잭션은 호출하는 쪽(main)이 BEGIN/COMMIT으로 감싼다.
 * @returns 적재한 행 수
 */
async function writeNeon<K extends string>(
  db: Client,
  rows: readonly Record<K, Column>[],
  keys: readonly K[],
  tableName: TableName,
): Promise<number> {
  // 테이블마다 다른 리터럴 타입을 열 이름 → PG 타입 맵으로 넓힌다. (키는 아래에서 런타임에 검사한다.)
  const spec: Readonly<Record<string, PgType>> = TABLE_SPECS[tableName];
  if (!spec) throw new Error(`알 수 없는 테이블: ${tableName}`);
  for (const key of keys) {
    if (!(key in spec)) throw new Error(`${tableName} 테이블에 없는 열: ${key}`);
  }

  const nRows = rows.length;
  if (nRows === 0) {
    // 가져오기 실패 등으로 빈 데이터가 오면 기존 데이터를 지우지 않고 멈춘다.
    throw new Error(`${tableName}: 적재할 행이 없습니다.`);
  }

  const table = `"${tableName}"`;
  // JS 쪽 키는 TSV 헤더 그대로(has_layer_ELH)지만, DB 열 이름은 Postgres 관례대로 소문자(has_layer_elh)다.
  // 그래야 나중에 SQL을 쓸 때 따옴표 없이 has_layer_elh라고 쓸 수 있다.
  const columns = keys.map((key) => `"${key.toLowerCase()}"`).join(', ');
  // 행 배열을 열마다 배열 하나로 모아 파라미터로 넘기고 unnest로 다시 행으로 펼친다.
  // 행 수가 늘어도 파라미터는 열 수만큼이다.
  const arrays = keys.map((key, i) => `$${i + 1}::${spec[key]}[]`).join(', ');

  await db.query(
    `INSERT INTO ${table} (${columns}) SELECT * FROM unnest(${arrays})`,
    keys.map((key) => rows.map((row) => row[key])),
  );
  return nRows;
}

export { writeTSV, connectNeon, verifySchema, writeNeon };
