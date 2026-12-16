import { DeleteObjectsCommand, ListObjectVersionsCommand } from '@aws-sdk/client-s3';

// Remove current objects, historical versions and delete markers. Callers keep
// their durable metadata until this succeeds so interrupted purges can retry.
export const purgeAttachmentObjects = async ({ s3, bucket, prefix, exactKey = false }) => {
  let KeyMarker;
  let VersionIdMarker;
  do {
    const versions = await s3.send(
      new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix, KeyMarker, VersionIdMarker }),
    );
    const objects = [...(versions.Versions ?? []), ...(versions.DeleteMarkers ?? [])]
      .filter((version) => !exactKey || version.Key === prefix)
      .map((version) => ({ Key: version.Key, VersionId: version.VersionId }));
    if (objects.length) {
      const deleted = await s3.send(
        new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects } }),
      );
      if (deleted.Errors?.length) {
        throw new Error(
          `S3 rejected ${deleted.Errors.length} attachment deletion(s) under ${prefix}`,
        );
      }
    }
    KeyMarker = versions.NextKeyMarker;
    VersionIdMarker = versions.NextVersionIdMarker;
    if (!versions.IsTruncated) break;
  } while (KeyMarker);
};
