export function validateBusinessDraft(data) {
  if (
    (data.title != null && typeof data.title !== 'string') ||
    (data.prompt != null && typeof data.prompt !== 'string') ||
    (!data.title?.trim() && !data.prompt?.trim())
  )
    return { error: 'A title or prompt is required' };
  const unexpected = Object.keys(data).filter(
    (key) => !['draftOnly', 'title', 'prompt', 'source', 'draftSetup'].includes(key),
  );
  if (unexpected.length)
    return { error: 'Configure the draft after creating it', fields: unexpected };
  if (data.draftSetup != null) {
    const setup = data.draftSetup;
    if (
      typeof setup !== 'object' ||
      Array.isArray(setup) ||
      Object.keys(setup).some(
        (key) => !['requestedReleaseId', 'testReleaseMode', 'fromIntentId'].includes(key),
      ) ||
      ['requestedReleaseId', 'fromIntentId'].some(
        (key) =>
          setup[key] !== undefined &&
          (typeof setup[key] !== 'string' || !setup[key].trim() || setup[key].length > 512),
      ) ||
      (setup.testReleaseMode !== undefined && typeof setup.testReleaseMode !== 'boolean')
    )
      return { error: 'draftSetup contains invalid setup choices' };
  }
  return null;
}
