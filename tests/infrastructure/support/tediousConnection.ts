import { Connection } from 'tedious'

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
