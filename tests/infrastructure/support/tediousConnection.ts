import { Connection, Request } from 'tedious'

export function openTediousConnection(): Promise<Connection> {
  const connection = new Connection({
    server: process.env.MSSQL_HOST ?? 'localhost',
    authentication: { type: 'default', options: { userName: process.env.MSSQL_USER || 'sa', password: process.env.MSSQL_PASSWORD } },
    options: {
      port: parseInt(process.env.MSSQL_PORT || '1433'),
      database: process.env.MSSQL_DB || 'test_db',
      trustServerCertificate: true,
      encrypt: false,
    },
  })
  return new Promise((resolve, reject) => {
    connection.connect((error) => (error ? reject(error) : resolve(connection)))
  })
}

export function firstColumnOf(connection: Connection, sql: string): Promise<unknown[]> {
  const values: unknown[] = []
  return new Promise((resolve, reject) => {
    const request = new Request(sql, (error) => (error ? reject(error) : resolve(values)))
    request.on('row', (row: { value: unknown }[]) => values.push(row[0].value))
    connection.execSqlBatch(request)
  })
}
