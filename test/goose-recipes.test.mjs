import assert from 'node:assert';
import { test } from 'node:test';
import * as fs from 'node:fs';

test('Recipes and Configs Structure', async () => {
    const recipes = [
        'local/goose/recipes/builder-reviewer.yaml',
        'local/goose/recipes/chemeng-research-and-calc.yaml',
        'local/goose/recipes/content-and-research.yaml',
        'local/goose/recipes/daily-ops-brief.yaml',
        'local/goose/recipes/granola-weekly-archive.yaml',
        'local/goose/recipes/weekly-hygiene.yaml'
    ];

    for (const recipe of recipes) {
        const content = fs.readFileSync(recipe, 'utf8');
        // Basic YAML validation: verify version/title/description existence
        assert.match(content, /version: "1\.0\.0"/);
        assert.match(content, /title:/);
        assert.match(content, /description:/);
    }

    const tomlContent = fs.readFileSync('local/cc-connect/config.example.toml', 'utf8');
    // Basic TOML validation
    assert.match(tomlContent, /\[slack\]/);
    assert.match(tomlContent, /mode = "socket"/);
});
