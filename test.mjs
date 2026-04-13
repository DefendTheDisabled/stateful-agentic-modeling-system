import { pipeline } from '@huggingface/transformers';

async function main() {
  try {
    const pipe = await pipeline('feature-extraction', 'Xenova/nomic-embed-text-v1.5', { dtype: 'q8' });
    const texts = ['This is a test document.', 'This is another test.'];
    const result = await pipe(texts, { pooling: 'mean', normalize: true });
    
    console.log("Constructor:", result.constructor.name);
    console.log("Dims:", result.dims);
    console.log("Type of .data:", result.data.constructor.name);
    console.log("Length of .data:", result.data.length);
  } catch (err) {
    console.error(err);
  }
}
main();
