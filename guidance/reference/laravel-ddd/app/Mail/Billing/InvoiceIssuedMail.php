<?php

declare(strict_types=1);

namespace App\Mail\Billing;

use Illuminate\Mail\Mailable;
use Illuminate\Mail\Mailables\Content;
use Illuminate\Mail\Mailables\Envelope;

final class InvoiceIssuedMail extends Mailable
{
    public function __construct(public readonly string $invoiceNumber) {}

    public function envelope(): Envelope
    {
        return new Envelope(subject: 'Invoice '.$this->invoiceNumber.' was issued');
    }

    public function content(): Content
    {
        return new Content(htmlString: '<p>Invoice '.e($this->invoiceNumber).' was issued.</p>');
    }
}
