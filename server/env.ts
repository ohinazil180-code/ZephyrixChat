import dotenv from 'dotenv';

for (const file of ['.env.development.local', '.env.local', '.env']) {
  dotenv.config({ path: file });
}
