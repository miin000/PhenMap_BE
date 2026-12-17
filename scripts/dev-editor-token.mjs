import { createHmac } from 'node:crypto';

const [subject = 'local-editor', role = 'Admin'] = process.argv.slice(2);
const secret = process.env.JWT_SECRET;
if (!secret || secret.length < 32) {
  throw new Error('Set JWT_SECRET to at least 32 characters before creating a local editor token.');
}
if (!['Admin', 'Facility Manager'].includes(role)) {
  throw new Error('Role must be Admin or Facility Manager.');
}
if (!subject.trim() || subject.length > 200) throw new Error('Subject must contain 1 to 200 characters.');

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const header = encode({ alg: 'HS256', typ: 'JWT' });
const now = Math.floor(Date.now() / 1000);
const payload = encode({ sub: subject, role, iat: now, exp: now + 3600 });
const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
console.log(`${header}.${payload}.${signature}`);
