#!/usr/bin/env node

const { execSync } = require('child_process');

const args = process.argv.slice(2);
console.log('Args:', args);

try {
  const diffOutput = execSync(
    `git -C "${args[0]}" diff "${args[1]}" --unified=3`,
    { encoding: 'utf-8', stdio: 'pipe' }
  );
  console.log('Diff output:', diffOutput);
} catch (error) {
  console.error('Error:', error.message);
  if (error.stdout) {
    console.log('Stdout:', error.stdout);
  }
}
