<?php

declare(strict_types=1);

/*
 * The legacy list of the architecture baseline (MAP-03, TEST-08).
 *
 * Each entry is a path from the repository root: one file, or one directory
 * with everything under it. ArchitectureTest.php exempts a listed path from
 * every check. It exempts nothing else: new code that imports a listed class
 * is still reported.
 *
 * Add an entry only for code that existed before the repository adopted the
 * standard. Remove the entry in the change that brings the code under the
 * standard or deletes it. The suite fails when a listed path no longer exists.
 *
 * Examples:
 *     'app/Models/LegacyOrder.php',
 *     'app/Http/Controllers/Legacy',
 *     'app/Services',
 *     'routes/legacy.php',
 *     'resources/views/legacy',
 */

return [];
