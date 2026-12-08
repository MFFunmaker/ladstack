<?php

// plant: app/Mail/PlantedRootMail.php
// check: pest
// by: Mail and Notifications classes live in a context directory
// rule: A mailable cannot live at the root of app/Mail (IMP-08)

declare(strict_types=1);

namespace App\Mail;

final class PlantedRootMail {}
