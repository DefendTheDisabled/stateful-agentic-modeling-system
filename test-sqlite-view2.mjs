import { Database } from 'bun:sqlite';

const db = new Database(':memory:');
db.run('CREATE TABLE vecs (id INTEGER, data BLOB)');

// Create a flat buffer of 4 vectors, each 2 floats
const flat = new Float32Array([
  1, 2,  // vec 0
  3, 4,  // vec 1
  5, 6,  // vec 2
  7, 8   // vec 3
]);
const buffer = flat.buffer;

// Extract vector 1 (3, 4)
const vec1 = new Float32Array(buffer, 2 * 4, 2); 
db.run('INSERT INTO vecs (id, data) VALUES (?, ?)', [1, vec1]);

const row = db.query('SELECT data FROM vecs WHERE id = 1').get();

// row.data is a Uint8Array in bun:sqlite
const u8 = row.data;
const storedData = new Float32Array(u8.buffer, u8.byteOffset, u8.byteLength / 4);

console.log("Original vec1 length:", vec1.length);
console.log("Original vec1 data:", [...vec1]);
console.log("Stored BLOB length in bytes:", u8.byteLength);
console.log("Stored Float32Array length:", storedData.length);
console.log("Stored Float32Array data:", [...storedData]);

if (storedData.length === 2 && storedData[0] === 3 && storedData[1] === 4) {
  console.log("SUCCESS: bun:sqlite respects TypedArray view boundaries.");
} else {
  console.log("FAIL: bun:sqlite ignored boundaries and read the whole buffer or wrong bytes.");
}
