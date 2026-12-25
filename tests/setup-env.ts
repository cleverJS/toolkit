import { config } from 'dotenv'

const setInShell = { ...process.env }

config({ path: '.env', override: true })
config({ path: '.env.test', override: true })
Object.assign(process.env, setInShell)
