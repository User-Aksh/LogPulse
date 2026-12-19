import 'dotenv/config';
import express from 'express';
import { client, testConnection } from './elasticClient.js';

const app = express();
const PORT = process.env.PORT || 3000;

app.get('/health', async (req, res) => {
  try {
    await client.ping();
    res.status(200).json({ status: 'ok', elastic: 'connected' });
  } catch {
    res.status(503).json({ status: 'error', elastic: 'disconnected' });
  }
});

try {
  await testConnection();
} catch (error) {
  console.error('Failed to connect to Elasticsearch:', error);
  process.exit(1);
}

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
