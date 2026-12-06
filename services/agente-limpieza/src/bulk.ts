import type { AnyBulkWriteOperation, Collection, Document } from 'mongodb';

const CHUNK_SIZE = 1_000;

export async function bulkWriteInChunks<T extends Document>(
  collection: Collection<T>,
  operations: AnyBulkWriteOperation<T>[],
): Promise<void> {
  for (let start = 0; start < operations.length; start += CHUNK_SIZE) {
    await collection.bulkWrite(operations.slice(start, start + CHUNK_SIZE), { ordered: false });
  }
}
