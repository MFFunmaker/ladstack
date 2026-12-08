<?php

declare(strict_types=1);

namespace App\Http\Controllers\Billing;

use App\Application\Billing\DTOs\IssueInvoiceRequest;
use App\Application\Billing\UseCases\IssueInvoice;
use App\Application\Shared\DTOs\Actor;
use App\Domain\Shared\ValueObjects\UserId;
use App\Http\Requests\Billing\IssueInvoiceFormRequest;
use App\Models\User;
use Illuminate\Http\JsonResponse;

/**
 * Entrypoint: maps the request to a Request DTO and calls one use case.
 * It catches no exception. The exception map in bootstrap/app.php turns
 * UnauthorizedAction, ResourceNotFound, StaleRevision, and
 * BusinessRuleViolation into HTTP statuses.
 */
final class IssueInvoiceController
{
    public function __invoke(IssueInvoiceFormRequest $request, IssueInvoice $issueInvoice): JsonResponse
    {
        /** @var User $user The auth middleware guarantees a signed-in user. */
        $user = $request->user();

        /** @var array{number: string} $validated */
        $validated = $request->validated();

        $result = $issueInvoice->execute(new IssueInvoiceRequest(
            actor: Actor::user(UserId::fromString($user->uuid)),
            number: $validated['number'],
        ));

        return new JsonResponse(['invoiceId' => $result->invoiceId, 'version' => $result->version], 201);
    }
}
