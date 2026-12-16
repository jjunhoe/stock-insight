// 어느 폴더에서 실행하든 프로젝트의 .env 를 읽는다.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

dotenv.config({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), '../.env'), quiet: true });
