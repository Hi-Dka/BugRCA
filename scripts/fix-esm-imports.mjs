import fs from 'node:fs';
import path from 'node:path';

const DIST_DIRS = [
    path.resolve('packages/shared/dist'),
    path.resolve('packages/gateway/dist'),
    path.resolve('packages/client/dist'),
];

const KNOWN_EXTENSIONS = /\.(?:[cm]?js|json|node)$/i;

/**
 * Matches static import/export `from '...'`, bare side-effect `import '...'`, and `import('...')`
 * with relative specifiers (`./` or `../`).
 */
const RELATIVE_SPECIFIER_RE =
    /((?:\b(?:import|export)\b[^'"\n;]*?\bfrom\s*|\bimport\s*\(\s*|\bimport\s+))(['"])(\.\.?\/[^'"]+)\2/g;

function resolveRelativeSpecifier(filePath, specifier) {
    if (KNOWN_EXTENSIONS.test(specifier)) {
        return specifier;
    }

    const dir = path.dirname(filePath);
    const cleaned = specifier.replace(/\/+$/, '');
    const resolved = path.resolve(dir, cleaned);

    if (fs.existsSync(`${resolved}.js`) && fs.statSync(`${resolved}.js`).isFile()) {
        return `${cleaned}.js`;
    }
    if (fs.existsSync(path.join(resolved, 'index.js')) && fs.statSync(path.join(resolved, 'index.js')).isFile()) {
        return `${cleaned}/index.js`;
    }

    return specifier;
}

function walkJsFiles(rootDir, results = []) {
    if (!fs.existsSync(rootDir)) {
        return results;
    }
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
        const fullPath = path.join(rootDir, entry.name);
        if (entry.isDirectory()) {
            walkJsFiles(fullPath, results);
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
            results.push(fullPath);
        }
    }
    return results;
}

let updatedFiles = 0;

for (const distDir of DIST_DIRS) {
    for (const filePath of walkJsFiles(distDir)) {
        const source = fs.readFileSync(filePath, 'utf8');
        const rewritten = source.replace(
            RELATIVE_SPECIFIER_RE,
            (match, prefix, quote, specifier) => {
                const next = resolveRelativeSpecifier(filePath, specifier);
                return next === specifier ? match : `${prefix}${quote}${next}${quote}`;
            },
        );
        if (rewritten !== source) {
            fs.writeFileSync(filePath, rewritten, 'utf8');
            updatedFiles += 1;
        }
    }
}

console.log(`Rewrote relative ESM import specifiers in ${updatedFiles} emitted JS file(s).`);
