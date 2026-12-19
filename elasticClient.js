import { Client } from '@elastic/elasticsearch';

export const client = new Client({
  node: process.env.ELASTIC_NODE,
  auth: {
    apiKey: process.env.ELASTIC_API_KEY,
  },
});

export async function testConnection() {
  await client.ping();
  console.log('Elasticsearch connection successful');
}
