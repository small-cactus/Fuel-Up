// A filtered run builds the fixture only if a selected test needs it. Share failures too.
function lazyFixture(build) {
  let result;
  return () => result ??= Promise.resolve().then(build);
}

module.exports = { lazyFixture };
